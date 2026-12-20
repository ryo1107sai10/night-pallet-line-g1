import {audit,automationForScopedStore,conflict,digest,Fault,forbidden,missing,scope,type Actor,type Config,type DB} from './core.js'
import {channel,channelCredentials,connectionProgress,type LineAPI} from './line.js'
import {googleBusy,overlaps,type InterviewGoogle} from './interview-availability.js'
import {platformPrincipal,supervisedTenantIds} from './platform.js'
import {deliveryNeedsAttention} from './service-delivery.js'
import {z} from 'zod'

export const acceptanceInput=z.strictObject({fingerprint:z.string().regex(/^[0-9a-f]{64}$/),received:z.literal(true).optional(),application:z.literal(true).optional(),booking:z.literal(true).optional(),overlap:z.literal(true).optional(),notification:z.literal(true).optional()})
type State='ready'|'action'|'off'|'warning'
type Check={id:string;label:string;state:State;detail:string;destination:string;required:boolean}
type ChannelRow={id:string;label:string;basic_id:string|null;stopped:boolean;revision:number;generation:number;purpose:string}
type Probe={overlap?:boolean;fingerprint:string;line_status:'ok'|'issue'|'not_set'|'partial';calendar_status:'ok'|'issue'|'not_set'|'off';checked_at:Date}
type HealthRow={id:string;name:string;tenant_name:string;revision:number;tenant_revision:number;stopped:boolean;
 auto_enabled:boolean;contract_active:boolean;eligible:boolean;auto_started:boolean;forms_enabled:boolean;recruitment_enabled:boolean;
 interviews_enabled:boolean;google_calendar_enabled:boolean;token_interviews_enabled:boolean;reminders_enabled:boolean;
 channels:ChannelRow[];forms:number;scenarios:number;drafts:number;intakes:number;slots:number;failures:number;overdue:number;
 calendar:string|null;google_events_disconnected:boolean;google_reconnect_required:boolean;published_fingerprint:unknown[];evidence:{booking:boolean}|null;probe:Probe|null;acceptance:{fingerprint:string;checked_at:Date}|null;last_received:Date|null}
export type HealthView={tenant:string;company:string;id:string;name:string;checks:Check[];progress:{done:number;total:number};ready:boolean;
 proof:Record<"received"|"application"|"booking"|"overlap"|"notification",boolean>;acceptance_ready:boolean;fingerprint:string;accepted_at:Date|null;probe_at:Date|null;probe_current:boolean;last_received:Date|null;channels:ChannelRow[]}
// Persist the independent component digests without exposing calendar identifiers in API responses.
const acceptanceKey=new WeakMap<HealthView,string>()
const check=(id:string,label:string,state:State,detail:string,destination:string,required=true):Check=>({id,label,state,detail,destination,required})

async function healthRows(db:DB,tenant:string,only:string){
 // Several reservation and form tables intentionally require exact store scope.
 // Never loosen their RLS just to produce an aggregate dashboard.
 await scope(db,tenant,only)
 const {rows}=await db.query<HealthRow>(`SELECT s.id,s.name,t.legal_name AS tenant_name,s.revision,t.revision AS tenant_revision,
 (s.stopped OR t.stopped) AS stopped,s.auto_enabled,s.contract_active,s.eligible_at IS NOT NULL AS eligible,s.auto_enabled_at IS NOT NULL AS auto_started,
 s.forms_enabled,s.recruitment_enabled,s.interviews_enabled,s.google_calendar_enabled,s.token_interviews_enabled,s.reminders_enabled,
 coalesce((SELECT jsonb_agg(jsonb_build_object('id',c.id,'label',c.label,'basic_id',c.basic_id,'stopped',c.stopped,'revision',c.revision,'generation',c.generation,'purpose',c.purpose) ORDER BY c.id)
   FROM channel c WHERE c.store_id=s.id AND c.disconnected_at IS NULL AND c.purpose IN ('recruitment','shared')),'[]') AS channels,
 (SELECT count(*)::int FROM workflow_form f JOIN channel c ON c.id=f.channel_id WHERE f.store_id=s.id AND f.purpose='recruitment' AND f.published AND NOT c.stopped) AS forms,
 (SELECT count(*)::int FROM scenario q JOIN scenario_version v ON v.scenario_id=q.id AND v.version=q.published_version
   JOIN channel c ON c.id=q.channel_id WHERE q.store_id=s.id AND NOT q.stopped AND NOT c.stopped AND v.graph->>'purpose'='recruitment') AS scenarios,
 (SELECT count(*)::int FROM scenario q WHERE q.store_id=s.id AND q.graph->>'purpose'='recruitment' AND q.published_version IS NULL) +
 (SELECT count(*)::int FROM recruitment_intake i WHERE i.store_id=s.id AND i.live IS NULL) AS drafts,
 (SELECT count(*)::int FROM recruitment_intake i JOIN channel c ON c.id=i.channel_id WHERE i.store_id=s.id AND i.live IS NOT NULL AND NOT c.stopped) AS intakes,
 (SELECT count(*)::int FROM interview_slot f JOIN channel c ON c.id=f.channel_id WHERE f.store_id=s.id AND f.method='onsite' AND f.published AND f.starts_at>now() AND NOT c.stopped
   AND NOT EXISTS(SELECT 1 FROM interview_booking b WHERE b.slot_id=f.id AND b.status='confirmed')
   AND NOT EXISTS(SELECT 1 FROM interview_block b WHERE b.store_id=s.id AND b.starts_at<f.ends_at AND b.ends_at>f.starts_at)) AS slots,
 (SELECT count(*)::int FROM service_delivery d WHERE d.store_id=s.id AND d.purpose='recruitment' AND d.first_attempt_at>=now()-interval '7 days' AND ${deliveryNeedsAttention}) +
 (SELECT count(*)::int FROM applicant_send a WHERE a.store_id=s.id AND a.first_attempt_at>=now()-interval '7 days' AND a.status IN ('failed','unknown')) AS failures,
 (SELECT count(*)::int FROM service_delivery d WHERE d.store_id=s.id AND d.purpose='recruitment' AND d.status IN ('queued','submitting') AND d.next_at<now()-interval '3 minutes' AND d.expires_at>now()) AS overdue,
 coalesce((SELECT calendar_id FROM interview_shared_calendar WHERE store_id=s.id),(SELECT calendar_id FROM interview_google_calendar WHERE store_id=s.id)) AS calendar,
 s.google_events_disconnected,EXISTS(SELECT 1 FROM interview_google_calendar WHERE store_id=s.id AND oauth_events AND reconnect_required_at IS NOT NULL) AS google_reconnect_required,
 jsonb_build_array(s.interview_hours_revision,
   (SELECT jsonb_agg(jsonb_build_array(f.id,f.revision) ORDER BY f.id) FROM workflow_form f WHERE f.store_id=s.id AND f.purpose='recruitment' AND f.published),
   (SELECT jsonb_agg(jsonb_build_array(q.id,q.published_version,q.stopped) ORDER BY q.id) FROM scenario q WHERE q.store_id=s.id AND q.graph->>'purpose'='recruitment' AND q.published_version IS NOT NULL),
   (SELECT jsonb_agg(jsonb_build_array(i.channel_id,i.live_revision) ORDER BY i.channel_id) FROM recruitment_intake i WHERE i.store_id=s.id AND i.live IS NOT NULL),
   (SELECT linked_at FROM interview_shared_calendar WHERE store_id=s.id),
   (SELECT md5(refresh_box) FROM interview_google_calendar WHERE store_id=s.id)
 ) AS published_fingerprint,
 (SELECT jsonb_build_object('booking',EXISTS(
     SELECT 1 FROM interview_booking b JOIN interview_slot sl ON sl.id=b.slot_id AND sl.method='onsite'
     WHERE b.channel_id=w.channel_id AND b.store_id=s.id AND b.applicant_key=w.subject AND b.status='confirmed'
       AND b.created_at>=f.submitted_at AND b.created_at>=coalesce((SELECT linked_at FROM interview_shared_calendar WHERE store_id=s.id),'-infinity')))
   FROM tester te JOIN channel c ON c.id=te.channel_id AND c.generation=te.generation AND NOT c.stopped AND c.disconnected_at IS NULL
    JOIN workflow_contact w ON w.channel_id=te.channel_id AND w.user_key=te.user_key AND w.purpose=te.purpose
    JOIN workflow_response f ON f.channel_id=w.channel_id AND f.purpose=w.purpose AND f.subject=w.subject AND f.submitted_at>=te.verified_at
   WHERE te.store_id=s.id AND te.purpose='recruitment' AND te.verified_at>=now()-interval '24 hours'
     AND te.id=(SELECT ts.tester_id FROM test_send ts WHERE ts.channel_id=c.id AND ts.generation=c.generation
       AND ts.status='accepted' AND ts.scenario_id IS NULL AND ts.source_id IS NULL
       AND NOT EXISTS(SELECT 1 FROM line_probe p WHERE p.id=ts.tester_id AND p.completed_at IS NULL) ORDER BY ts.created_at DESC,ts.id DESC LIMIT 1)
     AND te.verified_at>coalesce((SELECT checked_at FROM store_acceptance WHERE store_id=s.id),'-infinity')
   ORDER BY te.verified_at DESC,f.submitted_at DESC LIMIT 1) AS evidence,
 (SELECT to_jsonb(h)||jsonb_build_object('overlap',EXISTS(
   SELECT 1 FROM audit au WHERE au.store_id=h.store_id AND au.operation='store.health.probe' AND au.occurred_at=h.checked_at AND au.details->>'overlap'='true'
 )) FROM store_health_check h WHERE h.store_id=s.id) AS probe,
 (SELECT jsonb_build_object('fingerprint',a.fingerprint,'checked_at',a.checked_at) FROM store_acceptance a WHERE a.store_id=s.id) AS acceptance,
 (SELECT max(e.received_at) FROM webhook_event e WHERE e.store_id=s.id) AS last_received
 FROM store s JOIN tenant t ON t.id=s.tenant_id WHERE s.tenant_id=$1 AND ($2::uuid IS NULL OR s.id=$2) ORDER BY s.name,s.id`,[tenant,only??null])
 return rows
}
function makeView(processEnabled:boolean,google:InterviewGoogle,tenant:string,r:HealthRow,verified:Map<string,boolean>):HealthView{
 const legacy=digest(JSON.stringify([tenant,r.id,r.revision,r.tenant_revision,r.channels.map(c=>[c.id,c.revision,c.generation,c.stopped,verified.get(c.id)===true]),r.calendar??(r.google_events_disconnected?null:google.sharedCalendar(r.id))??null,r.published_fingerprint,...(r.google_reconnect_required?['oauth_reconnect_required']:[])]))
 const lineKey=digest(JSON.stringify([tenant,r.id,r.channels.map(c=>[c.id,c.generation,c.purpose])]))
 const googleKey=digest(JSON.stringify([tenant,r.id,r.calendar??(r.google_events_disconnected?null:google.sharedCalendar(r.id))??null,r.published_fingerprint.slice(-2)]))
 const composite=['v2',lineKey,googleKey].join(':')
 const fingerprint=digest(composite)
 const probe=r.probe&&(r.probe.fingerprint===fingerprint||r.probe.fingerprint===legacy)?r.probe:null
 const probeCurrent=!!probe&&Date.now()-new Date(probe.checked_at).getTime()<86400000
 const linked=!!(r.calendar||(!r.google_events_disconnected&&google.sharedCalendar(r.id)))
 const active=r.channels.filter(c=>!c.stopped),connected=active.filter(c=>verified.get(c.id))
 const lineOK=active.length>0&&connected.length===active.length&&probe?.line_status!=='issue'&&probe?.line_status!=='partial'
 const calOK=r.google_calendar_enabled&&linked&&!r.google_reconnect_required&&probe?.calendar_status!=='issue'
 const automation=r.contract_active&&r.eligible&&r.auto_enabled&&r.auto_started&&!r.stopped&&processEnabled
 const checks=[
  check('contract','契約・採用機能',r.contract_active&&r.eligible&&r.recruitment_enabled?'ready':'action',r.contract_active&&r.eligible&&r.recruitment_enabled?'契約・利用条件・採用機能は確認済み。':'契約・利用条件・採用機能を確認してください。','store'),
  check('line','公式LINE',lineOK?'ready':'action',!r.channels.length?'採用LINEが未登録です。':probe?.line_status==='issue'?'最新の疎通照合で問題が見つかりました。':probe?.line_status==='partial'?'一部の接続について実照合が未完了です。個別のLINE設定を確認してください。':active.length===0?'登録LINEが停止中です。':connected.length!==active.length?`稼働対象 ${active.length}件中 ${connected.length}件が接続検収済み。`:probe?.line_status==='ok'?'接続検収・直近の疎通照合ともに確認済み。':`接続検収済み ${connected.length}件。最新の疎通は「実際の接続を確認」で照合できます。`,'line'),
  check('calendar','Googleカレンダー',calOK?'ready':'action',!r.google_calendar_enabled?'Google照合がオフです。':!linked?'店舗専用カレンダーを接続してください。':r.google_reconnect_required?'Googleの認可が失効しました。再連携してください。':probe?.calendar_status==='issue'?'最新の空き時間照合に失敗しました。権限・共有設定を確認してください。':probe?.calendar_status==='ok'?'実際の空き時間照合に成功しました。':'接続情報は登録済み。最新の疎通を確認できます。','calendar'),
  check('forms','応募フォーム',r.forms_enabled&&r.forms>0?'ready':'action',r.forms_enabled&&r.forms>0?`公開中 ${r.forms}件。`:r.intakes?'フォーム機能や公開状態を確認してください。':'公開フォームがありません。LINEトーク型は公開時に自動作成されます。','forms'),
  check('steps','ステップ配信',r.scenarios+r.intakes>0?'ready':'action',r.scenarios+r.intakes>0?`公開中 ${r.scenarios+r.intakes}件・未公開 ${r.drafts}件。`:`公開中0件・下書き${r.drafts}件。`,'studio'),
  check('slots','対面面談枠',r.interviews_enabled&&r.token_interviews_enabled&&r.slots>0?'ready':'action',r.interviews_enabled&&r.token_interviews_enabled&&r.slots>0?`公開・未予約の枠 ${r.slots}件（Googleの空きは予約時に再確認）。`:'対面枠・予約機能を設定してください。','calendar'),
  check('automation','通常自動配信',automation&&r.reminders_enabled?'ready':'action',r.stopped?'店舗または法人の配信が停止中です。':!r.reminders_enabled?'面談通知がオフです。':automation?'通常配信の設定条件は有効です。':'契約、配信ON、利用条件またはサーバー許可を確認してください。','store'),
  check('delivery','送信エラー',r.failures||r.overdue?'warning':'ready',`直近7日の失敗・結果不明 ${r.failures}件、3分以上の送信待ち ${r.overdue}件。`,'delivery',false),
 ]
 const settingsReady=checks.filter(c=>c.required).every(c=>c.state==='ready')
 const acceptanceReady=settingsReady&&probeCurrent&&probe?.line_status==='ok'&&probe?.calendar_status==='ok'
 const previous=r.acceptance?.fingerprint
 const [version,prevLine,prevGoogle]=previous?.split(':')??[]
 const sameLine=previous===legacy||version==='v2'&&prevLine===lineKey
 const sameGoogle=previous===legacy||version==='v2'&&prevGoogle===googleKey
 const accepted=sameLine&&sameGoogle
 const proof={received:sameLine,notification:sameLine,application:sameLine||!!r.evidence,
   booking:accepted||!!r.evidence?.booking&&(!sameLine||sameGoogle),overlap:sameGoogle||!!(probeCurrent&&probe?.overlap&&probe.calendar_status==='ok')}
 checks.push(check('test','応募・面談実機確認',accepted&&settingsReady?'ready':'action',accepted&&settingsReady?'現在の接続で実機確認を記録済み。':accepted?'実機確認記録あり。最新の接続確認・設定状況を再確認してください。':r.acceptance?'接続が変更されました。変更に関係する項目を再確認してください。':'接続・応募・対面予約・通知・重複不可を実端末で確認してください。','test'))
 const required=checks.filter(c=>c.required),done=required.filter(c=>c.state==='ready').length
 const result:HealthView={proof,tenant,company:r.tenant_name,id:r.id,name:r.name,checks,progress:{done,total:required.length},ready:done===required.length&&!r.failures&&!r.overdue,
 acceptance_ready:acceptanceReady,fingerprint,accepted_at:accepted?new Date(r.acceptance!.checked_at):null,probe_at:r.probe?new Date(r.probe.checked_at):null,probe_current:!!probeCurrent,last_received:r.last_received,channels:r.channels}
 acceptanceKey.set(result,composite)
 return result
}
async function tenantHealth(db:DB,cfg:Config,google:InterviewGoogle,tenant:string,only?:string){
 await scope(db,tenant,undefined,true)
 const {rows:ids}=await db.query<{id:string}>('SELECT id FROM store WHERE tenant_id=$1 AND ($2::uuid IS NULL OR id=$2) ORDER BY name,id',[tenant,only??null])
 const result=[]
 for(const {id} of ids){
   const [r]=await healthRows(db,tenant,id)
   if(!r)continue
   const all=await connectionProgress(db),verified=new Map(all.map(c=>[c.id,c.verified]))
   result.push(makeView(await automationForScopedStore(db,cfg,r.id,tenant),google,tenant,r,verified))
 }
 return result
}
export async function masterHealth(db:DB,cfg:Config,google:InterviewGoogle,actor:Actor){
 if(actor.role!=='admin'||(!actor.agency&&!actor.platform))throw forbidden()
 return tenantHealth(db,cfg,google,actor.tenant_id)
}
export async function platformHealth(db:DB,cfg:Config,google:InterviewGoogle,credential:string|undefined){
 const p=await platformPrincipal(db,credential),ids=await supervisedTenantIds(db,p),out:HealthView[]=[]
 for(const tenant of ids)out.push(...await tenantHealth(db,cfg,google,tenant))
 await scope(db,p.tenant_id,undefined,true)
 return out
}
export async function storeHealth(db:DB,cfg:Config,google:InterviewGoogle,actor:Actor,store:string){
 if(actor.role!=='admin'||(!actor.agency&&!actor.platform))throw forbidden()
 const row=(await tenantHealth(db,cfg,google,actor.tenant_id,store))[0]
 if(!row)throw missing()
 return row
}
export async function probeStore(db:DB,cfg:Config,google:InterviewGoogle,line:LineAPI,actor:Actor,store:string){
 const view=await storeHealth(db,cfg,google,actor,store)
 await scope(db,actor.tenant_id,store)
 const active=view.channels.filter(c=>!c.stopped)
 // Bounded and explicitly initiated: never send LINE messages or change external settings.
 const probeOne=async(meta:ChannelRow)=>{
  try{const c=await channel(db,meta.id),cred=channelCredentials(cfg,c)
   if(!await line.checkToken(c,cred))return 'issue'
   if(c.module_channel_id)return 'partial'
   return await line.checkWebhook(cred,cfg.origin+'/api/v1/webhooks/line/'+c.id)?'ok':'issue'
  }catch{return 'issue'}
 }
 const details:string[]=[],started=Date.now()
 for(let i=0;i<active.length;i+=4){
  if(i&&Date.now()-started>24000)break
  details.push(...await Promise.all(active.slice(i,i+4).map(probeOne)))
 }
 const ls=!active.length?'not_set':details.includes('issue')?'issue':details.length<active.length||details.includes('partial')?'partial':'ok'
 const {rows:[calendar]}=await db.query<{enabled:boolean;linked:boolean;google_events_disconnected:boolean}>(`SELECT google_calendar_enabled AS enabled,google_events_disconnected,
   EXISTS(SELECT 1 FROM interview_shared_calendar WHERE store_id=$1) OR EXISTS(SELECT 1 FROM interview_google_calendar WHERE store_id=$1) AS linked FROM store WHERE id=$1`,[store])
 let gs:'ok'|'issue'|'off'|'not_set'='not_set'
 let overlap=false
 if(!calendar.enabled)gs='off'
 else if(!calendar.linked&&(calendar.google_events_disconnected||!google.sharedCalendar(store)))gs='not_set'
 else {
  const {rows:slots}=await db.query<{starts_at:Date;ends_at:Date}>(`SELECT sl.starts_at,sl.ends_at FROM interview_slot sl
   JOIN channel c ON c.id=sl.channel_id AND NOT c.stopped AND c.disconnected_at IS NULL
   WHERE sl.store_id=$1 AND sl.published AND sl.method='onsite' AND sl.starts_at>now() AND sl.ends_at<=now()+interval '7 days'
   AND NOT EXISTS(SELECT FROM interview_booking b WHERE b.slot_id=sl.id AND b.status='confirmed')
   AND NOT EXISTS(SELECT FROM interview_block b WHERE b.store_id=sl.store_id AND b.starts_at<sl.ends_at AND b.ends_at>sl.starts_at)
   ORDER BY sl.starts_at LIMIT 250`,[store])
  try{
   const range=slots.length?{starts_at:slots[0].starts_at,ends_at:new Date(Math.max(...slots.map(s=>+s.ends_at)))}:{starts_at:new Date(),ends_at:new Date(Date.now()+3600000)}
   const busy=await googleBusy(db,google,store,range,undefined,true)
   overlap=slots.some(slot=>busy.some(interval=>overlaps(interval,slot)))
   gs='ok'
  }catch{gs='issue'}
 }
 const current=await storeHealth(db,cfg,google,actor,store)
 if(current.fingerprint!==view.fingerprint)throw conflict()
 await scope(db,actor.tenant_id,store)
 await db.query(`INSERT INTO store_health_check(tenant_id,store_id,fingerprint,line_status,calendar_status)
 VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,store_id) DO UPDATE SET fingerprint=excluded.fingerprint,line_status=excluded.line_status,calendar_status=excluded.calendar_status,checked_at=now()`,[actor.tenant_id,store,view.fingerprint,ls,gs])
 await audit(db,actor.tenant_id,store,actor.id,'store.health.probe',store,null,{line:ls,calendar:gs,overlap})
 return storeHealth(db,cfg,google,actor,store)
}
export async function recordStoreAcceptance(db:DB,cfg:Config,google:InterviewGoogle,actor:Actor,store:string,input:z.infer<typeof acceptanceInput>){
 const row=await storeHealth(db,cfg,google,actor,store)
 if(row.fingerprint!==input.fingerprint)throw conflict()
 if(row.accepted_at)throw conflict()
 const manual=[]
 for(const key of ['received','application','booking','overlap','notification'] as const){
   if(row.proof[key])continue
   if(!input[key])throw new Fault(422,'HEALTH_EVIDENCE_REQUIRED','確認記録が不足しています。最新の内容を取得して未確認の項目を確認してください。')
   manual.push(key)
 }
 if(!row.acceptance_ready)throw new Fault(409,'HEALTH_NOT_READY','設定と実際の接続照合が済んでから実機確認を記録してください。')
 await scope(db,actor.tenant_id,store)
 await db.query(`INSERT INTO store_acceptance(tenant_id,store_id,fingerprint,checked_by) VALUES($1,$2,$3,$4)
 ON CONFLICT(tenant_id,store_id) DO UPDATE SET fingerprint=excluded.fingerprint,checked_by=excluded.checked_by,checked_at=now()`,[actor.tenant_id,store,acceptanceKey.get(row)!,actor.id])
 await audit(db,actor.tenant_id,store,actor.id,'store.health.acceptance',store,null,{confirmed_by_user:true,manual,proof:row.proof})
 return storeHealth(db,cfg,google,actor,store)
}
