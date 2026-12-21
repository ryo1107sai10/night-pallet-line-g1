import {applicantIntake,followupTarget,intakePromptLive,intakeAck} from './recruitment-intake.js'
import {intakeVariable,postQuestionStart,intakeFreeAgeHint,intakeAgeQuestion} from '../public/studio/interview-intake-template.mjs'
import type {RichFormat} from '../public/studio/message-format.mjs'
import {issueManageInterviewLink} from './interview-link.js'
import type pg from 'pg'
import { audit, automationForScopedStore, Fault, newId, scope, seal, tx, unseal, type Actor, type Config, type DB, type Route } from './core.js'
import { channel, channelCredentials, channelReady, messagingReady, testDeliveryConfirmed, type Channel, type LineAPI } from './line.js'
import { deliveryScope, messageBudget } from './delivery-budget.js'
import { locationOf } from './automation.js'
import { handoffUntil } from './line-handoff.js'
import { lockDispatch } from './dispatch-lock.js'
import { storeFeatures } from './store-features.js'
import type { WorkflowSubject } from './forms.js'
import { contactAddress } from './rich-menus.js'
import { issueInterviewLinkToken } from './interview-link.js'
import { storeHolidayStatus } from './japan-holidays.js'

type Kind='interview_confirm'|'interview_reminder'|'interview_waitlist'|'chat_reply'|'interview_link'|'customer_link'|'intake_prompt'|'interview_reminder_3h'|'interview_request'|'interview_request_result'
type Scheduled={kind:Kind;object:string;revision:number;due:Date;expiry:Date;body?:string;actor?:string;resumeConsent?:boolean}
type ServiceJob=WorkflowSubject & {id:string;kind:Kind;object_id:string;object_revision:number;body_box:string|null;
  actor_id:string|null;generation:number;scope_version:string;status:string;attempt:number;next_at:Date|number;expires_at:Date;
  first_attempt_at:Date|null}

export async function queueService(db:DB,cfg:Config,identity:WorkflowSubject,input:Scheduled){
  const c=await channel(db,identity.channel_id)
  if(c.disconnected_at)return
  const id=newId()
  const {rows:[saved]}=await db.query<{id:string}>(`INSERT INTO service_delivery
    (id,tenant_id,store_id,channel_id,purpose,subject,kind,object_id,object_revision,body_box,actor_id,generation,scope_version,next_at,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
    ON CONFLICT(channel_id,purpose,subject,kind,object_id,object_revision) DO UPDATE
      SET status='queued',next_at=excluded.next_at,expires_at=excluded.expires_at,reason=NULL
      WHERE $16 AND service_delivery.kind IN ('interview_reminder','interview_reminder_3h')
        AND service_delivery.status='cancelled' AND service_delivery.reason='応募者が通知を停止'
        AND service_delivery.attempt=0 AND service_delivery.first_attempt_at IS NULL
        AND service_delivery.generation=excluded.generation AND service_delivery.scope_version=excluded.scope_version
        AND service_delivery.expires_at>now()
    RETURNING id`,
  [id,identity.tenant_id,identity.store_id,identity.channel_id,identity.purpose,identity.subject,input.kind,input.object,input.revision,
    input.body===undefined?null:seal(cfg,'service:'+id,input.body),input.actor??null,c.generation,await deliveryScope(db,c.id),input.due,input.expiry,!!input.resumeConsent])
  return saved?.id
}

export async function interruptService(db:DB,clause:'object_id'|'subject'|'channel_id',value:string,reason:string,kinds:Kind[]){
  await db.query(`UPDATE service_delivery SET status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END,
    next_at='infinity',reason=$2 WHERE ${clause}=$1 AND kind=ANY($3)
    AND status IN ('queued','submitting','unknown')`,[value,reason,kinds])
}

async function testRecipient(db:DB,connection:Channel,userKey:string) {
  const {rowCount}=await db.query(`SELECT 1 FROM tester t JOIN test_send j ON j.tester_id=t.id
    WHERE t.channel_id=$1 AND t.user_key=$2 AND t.generation=$3 AND t.purpose='recruitment'
      AND t.verified_at IS NOT NULL AND t.expires_at>now() AND j.status='accepted'
      AND j.channel_id=t.channel_id AND j.generation=t.generation AND j.scenario_id IS NULL AND j.source_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM line_probe p WHERE p.id=t.id) LIMIT 1`,
  [connection.id,userKey,connection.generation])
  return !!rowCount
}

type Outbound={userKey:string;to:string;body:string;rich?:RichFormat;quickReplies?:{label:string;text:string}[];interviewRequest?:string}
async function messageFor(db:DB,cfg:Config,job:ServiceJob,timezone:string,connection:Channel,verificationOnly:boolean):Promise<Outbound|undefined>{
  if(job.kind==='chat_reply'){
    const {rows:[thread]}=await db.query<{address_box:string;user_key:string}>(`
      SELECT t.address_box,t.user_key FROM inbox_thread t JOIN staff f ON f.id=t.assigned_to
      WHERE t.id=$1 AND t.channel_id=$2 AND t.purpose=$3 AND t.state='handling' AND t.assigned_to=$4
        AND f.disabled_at IS NULL AND (f.role='admin' OR (f.agency_staff AND f.role IN ('manager',CASE WHEN t.purpose='recruitment' THEN 'recruiter' ELSE 'manager' END)
          AND EXISTS (SELECT 1 FROM store_grant g WHERE g.store_id=t.store_id AND g.staff_id=f.id)))
        AND (t.last_received_at>now()-interval '7 days' OR EXISTS (
          SELECT 1 FROM channel_relationship r WHERE r.channel_id=t.channel_id AND r.user_key=t.user_key AND r.following))
        AND NOT coalesce((SELECT kind='unfollow' FROM webhook_event e WHERE e.channel_id=t.channel_id AND e.user_key=t.user_key
          AND kind IN ('follow','refollow','unfollow') ORDER BY occurred_at DESC,(kind='unfollow') DESC LIMIT 1),false)`,
    [job.object_id,job.channel_id,job.purpose,job.actor_id])
    if(!thread||!job.body_box)return
    return {userKey:thread.user_key,to:unseal(cfg,'inbox-recipient:'+job.channel_id+':'+thread.user_key,thread.address_box),
      body:unseal(cfg,'service:'+job.id,job.body_box)}
  }
  const {rows:[contact]}=await db.query<{user_key:string;recipient_box:string;notices:boolean}>(`
    SELECT user_key,recipient_box,notices FROM workflow_contact WHERE channel_id=$1 AND purpose=$2 AND subject=$3`,
  [job.channel_id,job.purpose,job.subject])
  if(!contact)return
  // 本人が依頼したリンクの返信には、面談通知のオプトインを要求しない。
  if(!['interview_link','customer_link','intake_prompt','interview_request','interview_request_result'].includes(job.kind)&&!contact.notices)return
  if(verificationOnly&&job.kind!=='interview_link'&&job.kind!=='customer_link'&&!await testRecipient(db,connection,contact.user_key))return
  const {rows:[activity]}=await db.query<{kind:string|null;following:boolean|null;stop:boolean;recent_message:boolean}>(`SELECT
    EXISTS (SELECT 1 FROM webhook_event WHERE channel_id=$1 AND user_key=$2 AND generation=$4
      AND kind='message' AND occurred_at BETWEEN now()-interval '7 days' AND now()) AS recent_message,
    (SELECT kind FROM webhook_event WHERE channel_id=$1 AND user_key=$2 AND kind IN ('follow','refollow','unfollow')
      ORDER BY occurred_at DESC,(kind='unfollow') DESC LIMIT 1) AS kind,
    (SELECT following FROM channel_relationship WHERE channel_id=$1 AND user_key=$2) AS following,
    EXISTS (SELECT 1 FROM webhook_event e WHERE e.channel_id=$1 AND e.user_key=$2 AND e.stop_signal='all' AND e.processed_at IS NULL
      AND e.occurred_at>=coalesce((SELECT notices_changed_at FROM workflow_contact WHERE channel_id=$1 AND purpose='recruitment' AND subject=$3),'-infinity')) AS stop`,
  [job.channel_id,contact.user_key,job.subject,connection.generation])
  // 接続前からの友だちは follow の記録がない。LINEの1対1メッセージの送信許可は7日以内に限定する。
  const recentContact=activity.recent_message&&(verificationOnly||activity.following===true)
  if(activity.stop||activity.following===false||activity.kind==='unfollow'||(!activity.kind&&!recentContact))return
  const to=contactAddress(cfg,{...job,recipient_box:contact.recipient_box})
  if(job.kind==='intake_prompt'){
    const run=await intakePromptLive(db,cfg,connection,contact.user_key,job)
    if(!run||!job.body_box)return
    const quickReplies=run.stage==='invited'?[{label:'応募する',text:'応募する'}]:
      run.stage==='consent'?[{label:'通知ありで応募',text:'通知ありで応募'},{label:'通知なしで応募',text:'通知なしで応募'},{label:'応募取消',text:'応募取消'}]:run.choices?.map(text=>({label:text,text}))
    let body=unseal(cfg,'service:'+job.id,job.body_box)
    // The age question accepts several explicit textual forms in LINE.
    // Retain the old link endpoint, but do not send opening links or menus.
    if(run.stage==='age')body=intakeAgeQuestion(body)+'\n\n'+intakeFreeAgeHint
    return {userKey:contact.user_key,to,body,quickReplies}
  }
  if(job.kind==='interview_request'||job.kind==='interview_request_result'){
    const {rows:[r]}=await db.query<{state:string;valid:boolean}>(`SELECT r.state,(r.expires_at>now() AND t.expires_at>now() AND t.revoked_at IS NULL AND t.used_at IS NULL) AS valid
      FROM interview_line_request r JOIN interview_link_token t ON t.token_hash=r.link_token_hash
      WHERE r.id=$1 AND r.channel_id=$2 AND r.applicant_key=$3 AND r.user_key=$4 AND r.generation=$5`,[job.object_id,job.channel_id,job.subject,contact.user_key,connection.generation])
    if(!r||!job.body_box||job.kind==='interview_request'&&(r.state!=='pending'||!r.valid)||job.kind==='interview_request_result'&&r.state==='pending')return
    return {userKey:contact.user_key,to,body:unseal(cfg,'service:'+job.id,job.body_box),interviewRequest:job.kind==='interview_request'?job.object_id:undefined}
  }
  if(job.kind==='interview_link'||job.kind==='customer_link'){
    if(!job.body_box)return
    return {userKey:contact.user_key,to,body:unseal(cfg,'service:'+job.id,job.body_box)}
  }
  if(job.kind==='interview_waitlist'){
    const slot=unseal(cfg,'service:'+job.id,job.body_box!)
    const {rows:[entry]}=await db.query<{starts_at:Date;ends_at:Date}>(`SELECT s.starts_at,s.ends_at FROM interview_waitlist w JOIN interview_slot s ON s.id=$3 AND s.channel_id=w.channel_id
      WHERE w.channel_id=$1 AND w.applicant_key=$2 AND w.until_at>=s.starts_at AND s.starts_at>now() AND w.method=s.method
      AND s.published AND NOT EXISTS (SELECT 1 FROM interview_booking b WHERE b.channel_id=w.channel_id AND b.status='confirmed'
        AND (b.slot_id=s.id OR (b.applicant_key=w.applicant_key AND EXISTS (SELECT 1 FROM interview_slot f WHERE f.id=b.slot_id AND f.starts_at>now()))))`,
    [job.channel_id,job.subject,slot])
    if(!entry||await storeHolidayStatus(db,job.store_id,entry.starts_at,entry.ends_at))return
    // 空き案内のURLは、送信時点で面談予約リンク（トークン）を発行して同梱する。
    const features=await storeFeatures(db,job.store_id)
    if(!features.token_interviews_enabled)return
    const link=await issueInterviewLinkToken(db,cfg,connection,to)
    return {userKey:contact.user_key,to,body:'面談の受付枠に変更がありました。下記のURLから最新の空き状況をご確認ください。\n'+link.url}
  }
  const {rows:[booking]}=await db.query<{starts_at:Date;method:string;instructions:string}>(`SELECT s.starts_at,s.method,s.instructions
    FROM interview_booking b JOIN interview_slot s ON s.id=b.slot_id
    WHERE b.id=$1 AND b.channel_id=$2 AND b.applicant_key=$3 AND b.revision=$4 AND b.status='confirmed' AND s.starts_at>now()`,
  [job.object_id,job.channel_id,job.subject,job.object_revision])
  if(!booking)return
  const at=new Intl.DateTimeFormat('ja-JP',{dateStyle:'long',timeStyle:'short',timeZone:timezone}).format(booking.starts_at)
  const intake=(job.kind==='interview_confirm'||job.kind==='interview_reminder_3h')?await applicantIntake(db,connection,job.subject):undefined
  if(job.kind==='interview_reminder_3h'&&(!intake?.live.reminder3h||+booking.starts_at-Date.now()>3*3600000||+booking.starts_at-Date.now()<30*60000))return
  if(intake&&['interview_confirm','interview_reminder_3h'].includes(job.kind)){
    const current=job.kind==='interview_confirm'?intake.live.confirm:intake.live.reminder
    const store=(await locationOf(db,job.store_id)).name
    const body=[intakeVariable(current,{booking:at,store}),booking.instructions].filter(Boolean).join('\n')
    let manage=job.body_box?unseal(cfg,'service:'+job.id,job.body_box):undefined
    if(!manage){
      manage=await issueManageInterviewLink(db,cfg,job,job.object_id)
      if(manage)await db.query('UPDATE service_delivery SET body_box=$2 WHERE id=$1',[job.id,seal(cfg,'service:'+job.id,manage)])
    }
    const buttons=[...(manage?[{label:'予約の変更・キャンセル',url:manage}]:[]),
      ...(intake.live.faqUrl?[{label:'よくある質問',url:intake.live.faqUrl}]:[]),
      ...(intake.live.mapUrl?[{label:'お店の地図',url:intake.live.mapUrl}]:[])]
    const rich:RichFormat|undefined=buttons.length?{kind:'buttons',buttons}:undefined
    const followup=job.kind==='interview_confirm'&&intake.live.questions?.some(q=>q.after==='confirm')&&
      await followupTarget(db,connection,job.subject,{id:job.object_id,revision:job.object_revision})
    return {userKey:contact.user_key,to,body,rich,
      quickReplies:job.kind==='interview_reminder_3h'?[{label:'OK',text:intakeAck}]:
        followup?[{label:postQuestionStart,text:postQuestionStart}]:undefined}
  }
  const prefix=job.kind==='interview_reminder'?'面談のリマインドです。':'面談予約が確定しました。'
  // D4: 確定通知には、変更・取消用トークンURL（body_box）を同梱する。
  const manage=job.kind==='interview_confirm'&&job.body_box?unseal(cfg,'service:'+job.id,job.body_box):null
  return {userKey:contact.user_key,to,body:[prefix,at+'（'+(booking.method==='onsite'?'対面':'オンライン')+'）',booking.instructions,
    ...(manage?['予約の確認・変更・取消はこちら',manage]:[])].filter(line=>line!=='').join('\n')}
}

const quotaFailures = "'LINEの通数を確認できません','LINEの月間通数に達しました'"
const knownRejection = `(d.status='failed' AND d.reason='LINEの送信制限に達しました'
  OR d.status='cancelled' AND d.reason IN (${quotaFailures}))`
export const deliveryNeedsAttention = `(d.status IN ('failed','unknown') OR ${knownRejection})`
export const automatedLineDeliveries = `
  SELECT id,store_id,channel_id,'customer' AS purpose,'step' AS kind,status,next_at,first_attempt_at,accepted_at,line_request_id,reason
    FROM automatic_send WHERE store_id=$1 AND $2='customer'
  UNION ALL
  SELECT id,store_id,channel_id,'recruitment','step',status,next_at,first_attempt_at,accepted_at,line_request_id,reason
    FROM applicant_send WHERE store_id=$1 AND $2='recruitment'
  UNION ALL
  SELECT id,store_id,channel_id,'customer','campaign',status,next_at,first_attempt_at,accepted_at,line_request_id,reason
    FROM campaign_delivery WHERE store_id=$1 AND $2='customer'`
const canRetryDelivery = `${knownRejection} AND d.kind IN ('chat_reply','interview_confirm')
  AND d.accepted_at IS NULL AND d.manual_retry_at IS NULL AND d.attempt<3
  AND d.first_attempt_at > now()-interval '30 minutes' AND d.expires_at > now()
  AND d.generation=c.generation AND d.scope_version=concat_ws(':',t.delivery_version,s.delivery_version,c.delivery_version)
  AND NOT (c.stopped OR s.stopped OR t.stopped)
  AND CASE WHEN d.kind='chat_reply' THEN s.inbox_enabled ELSE s.reminders_enabled END
  AND s.contract_active AND s.eligible_at IS NOT NULL`

export async function serviceHistory(db:DB,cfg:Config,store:string,purpose:WorkflowSubject['purpose'],failures=false){
  return (await db.query(`WITH history AS (
    SELECT d.id,d.channel_id,d.kind,d.status,d.next_at,d.first_attempt_at,d.accepted_at,d.line_request_id,d.reason,
      (${deliveryNeedsAttention}) AS needs_attention,coalesce($3 AND ${canRetryDelivery},false) AS retryable,
      coalesce(d.first_attempt_at,least(d.next_at,d.expires_at)) AS sort_at
    FROM service_delivery d JOIN channel c ON c.id=d.channel_id JOIN store s ON s.id=d.store_id
      JOIN tenant t ON t.id=d.tenant_id WHERE d.store_id=$1 AND d.purpose=$2
    UNION ALL
    SELECT id,channel_id,kind,status,next_at,first_attempt_at,accepted_at,line_request_id,reason,
      status IN ('failed','unknown'),false,coalesce(first_attempt_at,next_at) FROM (${automatedLineDeliveries}) automated
  )
  SELECT h.id,h.kind,h.status,h.next_at,h.first_attempt_at,h.accepted_at,h.line_request_id,h.reason,
    h.needs_attention,h.retryable,c.label FROM history h JOIN channel c ON c.id=h.channel_id
    WHERE NOT $4 OR needs_attention AND first_attempt_at>=now()-interval '7 days'
    ORDER BY h.sort_at DESC NULLS LAST,h.id LIMIT 100`,
  [store,purpose,await automationForScopedStore(db,cfg,store),failures])).rows
}

export async function retryService(db:DB,cfg:Config,actor:Actor,store:string,purpose:WorkflowSubject['purpose'],id:string){
  const unavailable=()=>new Fault(409,'LINE_RETRY_UNAVAILABLE','再送できる状態ではありません。最新の送信履歴を確認してください。')
  if(!await automationForScopedStore(db,cfg,store))throw unavailable()
  await lockDispatch(db,actor.tenant_id)
  const {rows:[job]}=await db.query<{channel_id:string}>(`UPDATE service_delivery d
    SET status='queued',next_at=now(),manual_retry_at=now(),reason=NULL
    FROM channel c,store s,tenant t WHERE d.id=$1 AND d.store_id=$2 AND d.purpose=$3
    AND c.id=d.channel_id AND s.id=d.store_id AND t.id=d.tenant_id AND ${canRetryDelivery}
    RETURNING d.channel_id`,[id,store,purpose])
  if(!job)throw unavailable()
  await audit(db,actor.tenant_id,store,actor.id,'line.service.retry',id)
  return job
}

async function markStopped(db:DB,job:ServiceJob,reason:string){
  await db.query("UPDATE service_delivery SET status=$2,next_at='infinity',reason=$3,body_box=CASE WHEN kind IN ('intake_prompt','interview_request','interview_request_result') THEN NULL ELSE body_box END WHERE id=$1",
    [job.id,job.attempt>1?'unknown':'cancelled',reason])
}

export async function deliverService(pool:pg.Pool,cfg:Config,api:LineAPI,r:Route,immediate=false){
  if(!cfg.external||!cfg.automation)return
  const locked=<T>(work:(db:DB)=>Promise<T>)=>tx(pool,async db=>{
    await scope(db,r.tenant_id,r.store_id)
    await lockDispatch(db,r.tenant_id)
    return work(db)
  })
  const claim=await locked(async db=>{
    const {rows:[pending]}=await db.query<ServiceJob>(`SELECT * FROM service_delivery
      WHERE channel_id=$1 AND status IN ('queued','submitting','unknown') AND next_at<=now()
      AND (NOT $2::boolean OR kind NOT IN ('interview_reminder','interview_reminder_3h'))
      ORDER BY next_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,[r.id,immediate])
    if(!pending)return
    if(pending.attempt>=3||+pending.expires_at<=Date.now()||
      pending.first_attempt_at&&Date.now()-+pending.first_attempt_at>=30*60000){
      await db.query("UPDATE service_delivery SET status=$2,next_at='infinity',reason='配信期限切れ',body_box=CASE WHEN kind IN ('intake_prompt','interview_request','interview_request_result') THEN NULL ELSE body_box END WHERE id=$1",
        [pending.id,pending.attempt?'unknown':'cancelled'])
      return null
    }
    const {rows:[job]}=await db.query<ServiceJob>(`UPDATE service_delivery SET status='submitting',
      attempt=attempt+1,first_attempt_at=coalesce(first_attempt_at,now()),next_at=now()+interval '45 seconds'
      WHERE id=$1 RETURNING *`,[pending.id])
    return {job,c:await channel(db,r.id)}
  })
  if(!claim)return claim===null
  const {job,c}=claim
  let quota:import('./line.js').LineQuota|null=null
  try{quota=await api.quota(channelCredentials(cfg,c))}catch{/* LINE quota must be available before a send. */}
  const send=await locked(async db=>{
    const {rows:[fresh]}=await db.query<ServiceJob>('SELECT * FROM service_delivery WHERE id=$1 FOR UPDATE',[job.id])
    if(fresh.status!=='submitting'||fresh.attempt!==job.attempt)return
    const connection=await channel(db,r.id)
    const location=await locationOf(db,r.store_id)
    const features=await storeFeatures(db,r.store_id)
    const enabled=job.kind==='chat_reply'?features.inbox_enabled:
      ['interview_link','interview_request','interview_request_result'].includes(job.kind)?features.interviews_enabled&&features.token_interviews_enabled:
      job.kind==='customer_link'?features.token_customers_enabled:
      job.kind==='intake_prompt'?features.forms_enabled&&features.recruitment_enabled&&features.interviews_enabled&&features.token_interviews_enabled:
      job.kind==='interview_waitlist'?features.waitlist_enabled&&features.interviews_enabled:features.reminders_enabled
    const belongs=connection.purpose==='shared'||connection.purpose===job.purpose
    const connected=['chat_reply','interview_link','customer_link','interview_request','interview_request_result'].includes(job.kind)?messagingReady(connection):channelReady(connection)
    const verificationOnly=!connected&&job.kind==='interview_confirm'&&testDeliveryConfirmed(connection)
    const ready=enabled&&belongs&&(connected||verificationOnly)&&job.generation===connection.generation&&
      !connection.stopped&&!location.stopped&&!location.tenant_stopped&&location.contract_active&&!!location.eligible_at
    if(fresh.next_at===Infinity||+job.expires_at<=Date.now()||!ready||job.scope_version!==await deliveryScope(db,r.id)){
      await markStopped(db,fresh,'店舗設定・停止状態・認証が変更されました')
      return
    }
    const message=await messageFor(db,cfg,job,location.timezone,connection,verificationOnly)
    const hold=!message?'予約または通知の同意が変更されました':
      await handoffUntil(db,job.channel_id,message.userKey)?'店長対応中':
      await messageBudget(db,location,null,undefined,job.id,{channel:connection.id,quota,kind:job.kind})
    if(!message||hold){await markStopped(db,fresh,hold??'通知対象外');return}
    return {promise:api.push(channelCredentials(cfg,connection),message.to,job.id,message.body,message.rich,message.quickReplies,message.interviewRequest)
      .catch(()=>({status:'unknown',requestId:null,authError:false,statusCode:undefined}))}
  })
  if(!send)return true
  const result=await send.promise
  await locked(async db=>{
    const status=job.attempt>1&&result.status==='failed'?'unknown':result.status
    const reason=status==='failed'?(result.authError?'LINE認証に失敗しました':
      result.statusCode===429?'LINEの送信制限に達しました':
      result.statusCode===400?'LINEが宛先または内容を受け付けませんでした':'LINEが送信要求を拒否'):null
    await db.query(`UPDATE service_delivery SET status=$3,line_request_id=$4,
      accepted_at=CASE WHEN $3='accepted' THEN now() ELSE accepted_at END,
      next_at=CASE WHEN $3='unknown' AND $6 AND attempt<3 AND next_at<>'infinity' THEN now()+interval '1 minute' ELSE 'infinity' END,
      reason=coalesce(reason,$5),body_box=CASE WHEN kind IN ('intake_prompt','interview_request','interview_request_result') AND $3 IN ('accepted','failed') THEN NULL ELSE body_box END
      WHERE id=$1 AND attempt=$2 AND status='submitting'`,
    [job.id,job.attempt,status,result.requestId,reason,result.status==='unknown'])
  })
  return true
}
