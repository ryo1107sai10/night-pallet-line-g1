import {history,archive,markPath,pinned,intakeFields,validateRoutes} from './intake-versions.js'
import {decision,seek,takeAnswer,tagReferences} from '../public/studio/intake-rules.mjs'
import {applicantTags,setScenarioTag} from './applicant-tags.js'
import {messageTiming} from '../public/studio/guidance.mjs'
import {activeFlows} from './studio-review.js'
import {z} from 'zod'
import {intakeTemplate,intakePlan,intakeConsent,questionSlots,questionError,maxExtraQuestions,questionPrompt,postQuestionStart,postQuestionDone,linkHeading,intakeVariable,normalizeAnswer,validIntakeAgeGate,matchesIntakeAgeGate,unblockSettings,isIntakeAgeSelection,intakeAgeRetry,intakeAgeReview,type IntakeSettings} from '../public/studio/interview-intake-template.mjs'
import {publicHttps} from '../public/studio/message-format.mjs'
import {audit,automationForScopedStore,conflict,Fault,forbidden,keyed,missing,newId,seal,unseal,uuid,type Actor,type Config,type DB} from './core.js'
import {channel,channelReady,type Channel} from './line.js'
import {locationOf} from './automation.js'
import {lockDispatch} from './dispatch-lock.js'
import {storeFeatures} from './store-features.js'
import {rememberContact} from './rich-menus.js'
import {submitForm,type WorkflowSubject} from './forms.js'
import {issueInterviewLinkToken} from './interview-link.js'
import {queueService} from './service-delivery.js'
import {handoffUntil} from './line-handoff.js'
import {readApplicantAge} from './recruitment-age.js'
import {parseReportedAge} from '../public/studio/engine.mjs'

const content=(variables:string[])=>z.string().trim().min(1).max(850).refine(s=>{
  const rest=s.replace(/\{\{(store|name|booking)\}\}/g,(marker,key)=>variables.includes(key)?'':marker)
  return !rest.includes('{{')&&!rest.includes('}}')
},'使用できない差し込み項目があります。')
const url=z.string().trim().max(2000).refine(s=>!s||publicHttps(s),'公開HTTPS URLを指定してください。')
const title=(n:number)=>z.string().trim().min(1).max(n).regex(/^[^\x00-\x1f\x7f]+$/).refine(t=>!t.includes('{{')&&!t.includes('}}'))
const key=z.string().regex(/^q_[a-zA-Z0-9_-]{1,40}$/)
const condition=z.strictObject({field:z.union([key,z.enum(['tag','self'])]),op:z.enum(['exact','prefix','suffix','contains','alias','gte','lte','eq']),values:z.array(title(80)).min(1).max(24)})
const route=z.strictObject({label:title(40),join:z.enum(['all','any']),conditions:z.array(condition).min(1).max(6),exclude:z.array(title(40)).max(12).optional(),
  add:title(80).optional(),remove:title(80).optional(),reply:content([]).optional(),ask:title(100).optional(),trigger:z.boolean().optional(),next:z.union([key,z.enum(['next','common','end','handoff'])])})
const settings=z.strictObject({
  faqs:z.array(z.strictObject({keys:z.array(title(40)).min(1).max(12),reply:content([])})).max(24).optional(),
  questions:z.array(z.strictObject({after:z.enum(questionSlots),text:title(100).refine(t=>!questionError(t)),id:key.optional(),
    mode:z.enum(['free','choice','both','message']).optional(),choices:z.array(title(20)).max(10).optional(),routes:z.array(route).max(10).optional(),
    priority:z.boolean().optional(),fallback:z.enum(['retry','next','handoff']).optional()})).max(maxExtraQuestions).optional(),
  greeting:content(['store']),name:content([]),station:content([]),age:content([]),
  thanks:content(['store','name']),confirm:content(['store','booking']).refine(s=>s.includes('{{booking}}'),'予約日時を入れてください。'),reminder:content(['store','booking']).refine(s=>s.includes('{{booking}}'),'予約日時を入れてください。'),
  faqUrl:url,mapUrl:url,reminder3h:z.boolean(),ageGate:z.strictObject({minAge:z.int().min(1).max(120).optional(),maxAge:z.int().min(1).max(120).optional(),holdMessage:content([])}).refine(validIntakeAgeGate).optional(),
  unblock:z.strictObject({mode:z.enum(['same','custom','off']),greeting:content(['store']),name:content([]),station:content([]),age:content([]),thanks:content(['store','name'])}).optional(),
})
export const intakeSaveInput=z.strictObject({channel:uuid,revision:z.int().min(0),settings})
export const intakeActionInput=z.strictObject({channel:uuid,revision:z.int().min(1),action:z.enum(['publish','stop']),pinRuns:z.boolean().optional(),protectExisting:z.boolean().optional(),reason:z.string().trim().min(1).max(200).optional()})
export type Intake={tenant_id:string;store_id:string;channel_id:string;revision:number;draft:IntakeSettings;live:IntakeSettings|null;live_revision:number|null;live_at:Date|null;form_id:string|null}
export type Run={id:string;channel_id:string;applicant_key:string;generation:number;config_revision:number;stage:string;step:number;answers_box:string|null;last_at:Date;expires_at:Date}
type Event={event_id:string;generation:number;user_key:string|null;recipient_box:string|null;kind:string;occurred_at:Date;stop_signal:string|null;action:string|null;intake_phrase_box:string|null}
const day=86400000
const keywords=[postQuestionStart,'応募する','通知ありで応募','通知なしで応募','応募取消','面談確認OK']
export const intakeStart='応募する'
export const intakeAck='面談確認OK'
const actorCheck=(actor:Actor)=>{if(!['admin','manager'].includes(actor.role))throw forbidden()}
async function record(db:DB,c:Channel){return (await db.query<Intake>('SELECT * FROM recruitment_intake WHERE channel_id=$1',[c.id])).rows[0]}
async function forStore(db:DB,store:string,id:string){
  const c=await channel(db,id)
  // A shared customer/recruitment account cannot infer that a new friend is applying for work.
  if(c.disconnected_at||c.store_id!==store||c.purpose!=='recruitment')throw missing()
  return c
}
export async function intakeView(db:DB,actor:Actor,store:string,id:string){
  actorCheck(actor);const c=await forStore(db,store,id),row=await record(db,c)
  return {...await history(db,c),revision:row?.revision??0,draft:row?.draft??intakeTemplate,live_revision:row?.live_revision??null,
    live:row?.live??null,confirmations:await confirmations(db,c),active:!!row?.live,stopped:!!row?.form_id&&!row?.live,readiness:await intakeReadiness(db,c)}
}
// The studio library uses the same intake record rather than creating a second
// executable scenario. Only saved records for the authorized store are listed.
export async function intakeList(db:DB,actor:Actor,store:string){
  actorCheck(actor)
  const {rows}=await db.query(`SELECT i.channel_id,c.label,c.basic_id,c.stopped AS channel_stopped,
    i.revision,i.live_revision,i.live IS NOT NULL AS active,
    i.form_id IS NOT NULL AND i.live IS NULL AS stopped,
    coalesce(i.draft->'unblock'->>'mode','same') AS unblock_mode,
    CASE WHEN i.live IS NULL THEN NULL ELSE coalesce(i.live->'unblock'->>'mode','same') END AS live_unblock_mode
    FROM recruitment_intake i JOIN channel c ON (c.tenant_id,c.store_id,c.id)=(i.tenant_id,i.store_id,i.channel_id)
    WHERE i.store_id=$1 AND c.disconnected_at IS NULL AND c.purpose='recruitment' ORDER BY c.label,c.id`,[store])
  return rows
}
async function confirmations(db:DB,c:Channel){
  return (await activeFlows(db,c.store_id,c.id)).filter(x=>x.graph.trigger==='interview_booked')
    .flatMap(({graph})=>{
      const timing=messageTiming(graph)
      return graph.nodes.filter(n=>n.type==='message').map((n,i)=>({name:graph.name+'・'+timing[i],body:n.body}))
    })
}
async function intakeReadiness(db:DB,c:Channel){
  const f=await storeFeatures(db,c.store_id),loc=await locationOf(db,c.store_id),problems:string[]=[]
  if(!channelReady(c))problems.push('LINEの接続・送受信テストを完了してください。')
  if(!f.recruitment_enabled||!f.forms_enabled||!f.interviews_enabled||!f.token_interviews_enabled||!f.reminders_enabled)
    problems.push('応募・回答フォーム・LINEからの面談予約・面談通知を有効にしてください。')
  if(!loc.contract_active||!loc.eligible_at||!loc.auto_enabled||!loc.auto_enabled_at||loc.stopped||loc.tenant_stopped||c.stopped)problems.push('店舗の自動配信・契約確認・停止設定をご確認ください。')
  // Do not silently replace or duplicate an already published onboarding scenario.
  const {rowCount}=await db.query(`SELECT 1 FROM scenario q JOIN scenario_version v ON v.scenario_id=q.id AND v.version=q.published_version
    WHERE v.graph->>'channel'=$1 AND NOT q.stopped AND v.graph->>'purpose'='recruitment' AND v.graph->>'trigger' IN ('follow','form') LIMIT 1`,[c.id])
  if(rowCount)problems.push('公開中の友だち追加・フォーム回答シナリオがあります。重複しないよう確認してから停止してください。')
  return problems
}
export async function saveIntake(db:DB,actor:Actor,store:string,input:z.infer<typeof intakeSaveInput>){
  actorCheck(actor);await lockDispatch(db,actor.tenant_id);const c=await forStore(db,store,input.channel)
  await validateRoutes(db,c,input.settings)
  const values=[c.tenant_id,c.store_id,c.id,JSON.stringify(input.settings),input.revision]
  const result=input.revision===0?await db.query(`INSERT INTO recruitment_intake (tenant_id,store_id,channel_id,draft)
    VALUES($1,$2,$3,$4) ON CONFLICT(channel_id) DO NOTHING RETURNING revision`,values.slice(0,4)):
    await db.query('UPDATE recruitment_intake SET draft=$4,revision=revision+1 WHERE tenant_id=$1 AND store_id=$2 AND channel_id=$3 AND revision=$5 RETURNING revision',values)
  if(!result.rowCount)throw conflict()
  await audit(db,actor.tenant_id,store,actor.id,'intake.draft',c.id)
  return intakeView(db,actor,store,c.id)
}
export async function changeIntake(db:DB,cfg:Config,actor:Actor,store:string,input:z.infer<typeof intakeActionInput>){
  actorCheck(actor);await lockDispatch(db,actor.tenant_id);const c=await forStore(db,store,input.channel),row=await record(db,c)
  if(!row||row.revision!==input.revision)throw conflict()
  if(input.action==='publish'){
    if(!await automationForScopedStore(db,cfg,c.store_id,c.tenant_id))throw new Fault(409,'INTAKE_NOT_READY','この店舗の実配信は無効です。')
    const issues=await intakeReadiness(db,c)
    if(issues.length)throw new Fault(409,'INTAKE_NOT_READY',issues[0])
    await validateRoutes(db,c,row.draft)
    if(row.live&&input.protectExisting&&!input.pinRuns){
      const pending=await db.query(`SELECT 1 FROM recruitment_intake_run WHERE channel_id=$1 AND stage NOT IN ('complete','cancelled','ended') AND expires_at>now()
        UNION ALL SELECT 1 FROM service_delivery WHERE channel_id=$1 AND kind IN ('intake_prompt','interview_reminder_3h') AND status IN ('queued','submitting','unknown') LIMIT 1`,[c.id])
      if(pending.rowCount)throw new Fault(409,'INTAKE_IN_PROGRESS','応募の回答中か送信待ちの通知があります。下書きを残し、対応完了後にもう一度公開してください。')
    }
    if((await confirmations(db,c)).length&&!input.reason)throw new Fault(409,'SEPARATE_REASON','予約後の案内と重なります。別送する理由を記入してください。')
    const formId=row.form_id??newId()
    const fields=intakeFields(row.draft)
    if(row.live&&row.live_revision)await archive(db,c,row.live_revision,row.live,undefined,row.live_at!)
    await archive(db,c,row.revision,row.draft,actor)
    if(!row.form_id)await db.query(`INSERT INTO workflow_form(id,tenant_id,store_id,channel_id,purpose,title,description,fields,published,chat_only)
      VALUES($1,$2,$3,$4,'recruitment','採用面談・LINEトーク型','LINEで入力した応募情報です。',$5,true,true)`,
    [formId,c.tenant_id,c.store_id,c.id,JSON.stringify(fields)])
    else await db.query(`UPDATE workflow_form SET fields=$2,revision=revision+1
      WHERE id=$1 AND channel_id=$3 AND chat_only AND fields IS DISTINCT FROM $2::jsonb`,[formId,JSON.stringify(fields),c.id])
    await db.query(`UPDATE recruitment_intake SET live=draft,live_revision=revision,live_at=now(),form_id=$2,revision=revision+1 WHERE channel_id=$1`,[c.id,formId])
  }else await db.query('UPDATE recruitment_intake SET live=NULL,live_revision=NULL,live_at=NULL,revision=revision+1 WHERE channel_id=$1',[c.id])
  if(input.action==='stop')await db.query('UPDATE recruitment_intake_version SET retired=true WHERE channel_id=$1 AND NOT retired',[c.id])
  if(input.action==='stop'||!input.pinRuns){
  await db.query("UPDATE recruitment_intake_run SET stage='cancelled',answers_box=NULL WHERE channel_id=$1 AND stage NOT IN ('complete','cancelled','ended')",[c.id])
  await db.query(`UPDATE service_delivery SET status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END,next_at='infinity',reason='面談テンプレートが変更されました'
    WHERE channel_id=$1 AND kind IN ('intake_prompt','interview_reminder_3h') AND status IN ('queued','submitting','unknown')`,[c.id])
  }
  await audit(db,actor.tenant_id,store,actor.id,'intake.'+input.action,c.id,input.reason??null)
  return intakeView(db,actor,store,c.id)
}
export async function activeIntake(db:DB,c:Channel){
  if(c.purpose!=='recruitment')return undefined
  const row=await record(db,c)
  return row?.live?row as Intake&{live:IntakeSettings;live_revision:number;live_at:Date;form_id:string}:undefined
}
export async function applicantIntake(db:DB,c:Channel,subject:string){
  const active=await activeIntake(db,c)
  if(!active)return
  const {rows:[run]}=await db.query<Run>('SELECT config_revision FROM recruitment_intake_run WHERE channel_id=$1 AND applicant_key=$2 AND generation=$3',[c.id,subject,c.generation])
  return run?(await pinned(db,active,run.config_revision))??active:active
}
// The signed webhook keeps text only for this opt-in conversation or exact commands.
export async function intakePhrase(db:DB,cfg:Config,c:Channel,eventId:string,userKey:string,phrase:string|null,when:number){
  if(!phrase||phrase.length>200||c.purpose!=='recruitment'||Date.now()-when>10*60000)return null
  const row=await activeIntake(db,c)
  if(!row)return null
  if(+row.live_at>when&&phrase===intakeStart)return null
  if(!keywords.includes(phrase)){
    const {rowCount}=await db.query(`SELECT 1 FROM recruitment_intake_run r JOIN workflow_contact w
      ON w.channel_id=r.channel_id AND w.purpose='recruitment' AND w.subject=r.applicant_key
      WHERE r.channel_id=$1 AND w.user_key=$2
        AND r.stage IN ('name','station','age','question','post_question') AND r.expires_at>now()`,[c.id,userKey])
    if(!rowCount)return null
  }
  return seal(cfg,'intake-event:'+c.id+':'+eventId,phrase)
}
export async function intakeDispatchReady(db:DB,c:Channel,cfg:Config,userKey:string){
  const f=await storeFeatures(db,c.store_id),loc=await locationOf(db,c.store_id)
  if(!await automationForScopedStore(db,cfg,c.store_id,c.tenant_id)||!channelReady(c)||c.stopped||loc.stopped||loc.tenant_stopped||!loc.contract_active||!loc.eligible_at||!loc.auto_enabled||
    !f.recruitment_enabled||!f.forms_enabled||!f.interviews_enabled||!f.token_interviews_enabled||!f.reminders_enabled)return false
  if(await handoffUntil(db,c.id,userKey))return false
  const {rowCount}=await db.query("SELECT 1 FROM inbox_thread i JOIN store s ON s.id=i.store_id WHERE i.channel_id=$1 AND i.user_key=$2 AND i.purpose='recruitment' AND i.state='handling' AND s.inbox_enabled",[c.id,userKey])
  return !rowCount
}
// Keep the entry source with temporary, encrypted run progress. Legacy run
// boxes contained only answers, so continue reading that shape as well.
type RunProgress={skipped?:string[];detail?:{index:number;answer:string};details?:{label:string;value:string}[];misses?:number;review?:string;entry:'basic'|'refollow';answers:Record<string,string>;ageFailures?:number;post?:{id:string;revision:number;response:string}}
function runProgress(cfg:Config,run:Run|undefined):RunProgress{
  if(!run?.answers_box)return {entry:'basic',answers:{}}
  const value=JSON.parse(unseal(cfg,'intake-run:'+run.id,run.answers_box))
  if((value.entry==='basic'||value.entry==='refollow')&&value.answers&&typeof value.answers==='object')return {...value,entry:value.entry,answers:value.answers,post:value.post,ageFailures:value.ageFailures===1||value.ageFailures===2?value.ageFailures:0}
  return {entry:'basic',answers:value}
}
const sealProgress=(cfg:Config,id:string,progress:RunProgress)=>seal(cfg,'intake-run:'+id,JSON.stringify(progress))
// Explicit review queue, separate from completed applications. No fake form
// submission or age value is created when a reply is ambiguous.
export async function listIntakeAgeReviews(db:DB,cfg:Config,actor:Actor,store:string){
  actorCheck(actor)
  const {rows}=await db.query<Run&{label:string}>(`SELECT r.*,c.label FROM recruitment_intake_run r
    JOIN channel c ON (c.tenant_id,c.store_id,c.id)=(r.tenant_id,r.store_id,r.channel_id)
    JOIN recruitment_intake i ON i.channel_id=r.channel_id
    WHERE r.store_id=$1 AND r.stage IN ('age_review','branch_review') AND r.expires_at>now() AND c.disconnected_at IS NULL
      AND r.generation=c.generation AND i.live IS NOT NULL ORDER BY r.last_at DESC LIMIT 100`,[store])
  return rows.map(run=>({id:run.id,revision:run.step,channel_label:run.label,name:runProgress(cfg,run).answers.name??'応募者',
    received_at:run.last_at,expires_at:run.expires_at,...(run.stage==='branch_review'?{review:runProgress(cfg,run).review}: {})}))
}
export const intakeAgeResumeInput=z.strictObject({revision:z.int().min(1)})
export async function resumeIntakeAgeReview(db:DB,cfg:Config,actor:Actor,store:string,id:string,input:z.infer<typeof intakeAgeResumeInput>){
  actorCheck(actor);await lockDispatch(db,actor.tenant_id)
  const {rows:[run]}=await db.query<Run&{user_key:string}>(`SELECT r.*,w.user_key FROM recruitment_intake_run r
    JOIN workflow_contact w ON w.channel_id=r.channel_id AND w.subject=r.applicant_key AND w.purpose='recruitment'
    WHERE r.id=$1 AND r.store_id=$2 AND r.stage IN ('age_review','branch_review') AND r.expires_at>now() FOR UPDATE OF r`,[id,store])
  if(!run)throw missing()
  if(run.step!==input.revision)throw conflict()
  const c=await forStore(db,store,run.channel_id),live=await activeIntake(db,c),row=live&&await pinned(db,live,run.config_revision)
  if(!row||run.generation!==c.generation||run.config_revision!==row.live_revision||!await intakeDispatchReady(db,c,cfg,run.user_key))
    throw new Fault(409,'INTAKE_REVIEW_UNAVAILABLE','自動配信・担当者対応・LINEの状態を確認してください。')
  const {rows:[relationship]}=await db.query<{following:boolean;stopped:boolean}>(`SELECT
    coalesce((SELECT following FROM channel_relationship WHERE channel_id=$1 AND user_key=$2),false) AS following,
    EXISTS(SELECT 1 FROM webhook_event e WHERE e.channel_id=$1 AND e.user_key=$2 AND e.stop_signal='all'
      AND e.occurred_at>=coalesce((SELECT notices_changed_at FROM workflow_contact WHERE channel_id=$1 AND purpose='recruitment' AND subject=$3),'-infinity')) AS stopped`,
  [c.id,run.user_key,run.applicant_key])
  if(!relationship.following||relationship.stopped)throw new Fault(409,'INTAKE_REVIEW_UNAVAILABLE','LINEの友だち状態・全配信停止をご確認ください。')
  const progress=runProgress(cfg,run);progress.ageFailures=0
  if(run.stage==='branch_review'){
    const plan=intakePlan(row.live),sequence=plan.filter(q=>(q.after==='confirm')===!!progress.post)
    const current=seek(sequence,progress).item
    if(!current||progress.post&&!await currentFollowup(db,c,run,progress))throw conflict()
    const stage=current.key.startsWith('extra_')?(progress.post?'post_question':'question'):current.key
    progress.misses=0;delete progress.review
    const {rows:[updated]}=await db.query<Run>("UPDATE recruitment_intake_run SET stage=$3,step=step+1,answers_box=$2,last_at=now() WHERE id=$1 RETURNING *",[id,sealProgress(cfg,run.id,progress),stage])
    await prompt(db,cfg,{tenant_id:c.tenant_id,store_id:c.store_id,channel_id:c.id,purpose:'recruitment',subject:run.applicant_key},updated,
      progress.detail?current.routes![progress.detail.index].ask!:current.text)
    await audit(db,actor.tenant_id,store,actor.id,'intake.branch_resumed',run.id)
    return {channel:c.id}
  }
  const {rows:[updated]}=await db.query<Run>(`UPDATE recruitment_intake_run SET stage='age',step=step+1,answers_box=$2,last_at=now()
    WHERE id=$1 RETURNING *`,[run.id,sealProgress(cfg,run.id,progress)])
  await prompt(db,cfg,{tenant_id:c.tenant_id,store_id:c.store_id,channel_id:c.id,purpose:'recruitment',subject:run.applicant_key},updated,intakeAgeRetry)
  await audit(db,actor.tenant_id,store,actor.id,'intake.age_review_resumed',run.id)
  return {channel:c.id}
}
// Only offer optional questions to the applicant who completed this version.
// Re-check consent, current booking and accepted confirmation on every reply.
export async function followupTarget(db:DB,c:Channel,subject:string,booking?:{id:string;revision:number}){
  const {rows:[target]}=await db.query<{id:string;revision:number;response:string;starts_at:Date}>(`
    SELECT b.id,b.revision,r.id AS response,s.starts_at FROM recruitment_intake i
    JOIN workflow_response r ON r.form_id=i.form_id AND r.channel_id=i.channel_id AND r.subject=$2
    JOIN workflow_contact w ON w.channel_id=i.channel_id AND w.subject=r.subject AND w.purpose='recruitment' AND w.notices
    LEFT JOIN recruitment_intake_run a ON a.channel_id=i.channel_id AND a.applicant_key=r.subject AND a.generation=$5
    LEFT JOIN recruitment_intake_version v ON v.channel_id=a.channel_id AND v.revision=a.config_revision AND NOT v.retired
    JOIN interview_booking b ON b.channel_id=i.channel_id AND b.applicant_key=r.subject AND b.status='confirmed'
    JOIN interview_slot s ON s.id=b.slot_id AND s.starts_at>now()
    WHERE i.channel_id=$1 AND r.submitted_at>=coalesce(v.published_at,i.live_at) AND r.followup_box IS NULL
      AND (($3::uuid IS NOT NULL AND b.id=$3 AND b.revision=$4) OR ($3 IS NULL AND EXISTS(
        SELECT 1 FROM service_delivery d WHERE d.channel_id=b.channel_id AND d.subject=r.subject AND d.kind='interview_confirm'
          AND d.object_id=b.id AND d.object_revision=b.revision AND d.status='accepted' AND d.generation=$5
          AND d.first_attempt_at>=coalesce(v.published_at,i.live_at))))
    LIMIT 1`,[c.id,subject,booking?.id??null,booking?.revision??null,c.generation])
  return target
}
async function currentFollowup(db:DB,c:Channel,run:Run,progress:RunProgress){
  if(!progress.post)return false
  const target=await followupTarget(db,c,run.applicant_key)
  return !!target&&target.id===progress.post.id&&target.revision===progress.post.revision&&target.response===progress.post.response
}
export async function processIntake(db:DB,cfg:Config,c:Channel,event:Event){
  if(c.purpose!=='recruitment'||!event.user_key||c.generation!==event.generation)return
  // Stop/delete pending answers regardless of whether the template is still active.
  if(event.kind==='unfollow'||event.stop_signal==='all'){
    await db.query(`UPDATE recruitment_intake_run r SET stage='cancelled',answers_box=NULL FROM workflow_contact w
      WHERE r.channel_id=$1 AND w.channel_id=r.channel_id AND w.subject=r.applicant_key AND w.purpose='recruitment' AND w.user_key=$2
      AND r.last_at<=$3 AND r.stage NOT IN ('complete','cancelled','ended')`,[c.id,event.user_key,event.occurred_at]);return
  }
  const active=await activeIntake(db,c)
  if(!active||Date.now()-+event.occurred_at>10*60000||
    !event.recipient_box||event.action||!['follow','refollow','message'].includes(event.kind))return
  const phrase=event.kind==='message'&&event.intake_phrase_box?unseal(cfg,'intake-event:'+c.id+':'+event.event_id,event.intake_phrase_box):null
  if(event.kind==='message'&&!phrase)return
  const user=unseal(cfg,'webhook:'+c.id+':'+event.event_id,event.recipient_box)
  const subject=keyed(cfg,'interview:'+c.id+':'+user)
  const identity:WorkflowSubject={tenant_id:c.tenant_id,store_id:c.store_id,channel_id:c.id,purpose:'recruitment',subject}
  if(phrase===intakeAck){
    // Only a current, already accepted 3h reminder may be confirmed. No personal data echoed.
    await db.query(`UPDATE interview_booking b SET arrival_confirmed_revision=b.revision,arrival_confirmed_at=now()
      FROM interview_slot s WHERE b.slot_id=s.id AND b.channel_id=$1 AND b.applicant_key=$2 AND b.status='confirmed'
      AND s.starts_at>now() AND EXISTS(SELECT 1 FROM service_delivery d WHERE d.channel_id=b.channel_id AND d.subject=b.applicant_key
        AND d.object_id=b.id AND d.object_revision=b.revision AND d.kind='interview_reminder_3h' AND d.status='accepted' AND d.first_attempt_at<=$3)`,
    [c.id,subject,event.occurred_at]);return
  }
  if(!await intakeDispatchReady(db,c,cfg,event.user_key))return
  const location=await locationOf(db,c.store_id)
  if(!location.auto_enabled_at||+event.occurred_at<+location.auto_enabled_at)return
  let run=(await db.query<Run>('SELECT * FROM recruitment_intake_run WHERE channel_id=$1 AND applicant_key=$2',[c.id,subject])).rows[0]
  if(run&&+event.occurred_at<=+run.last_at)return
  const row=run&&run.generation===c.generation&&event.kind==='message'&&phrase!==intakeStart?await pinned(db,active,run.config_revision):active
  if(!row||+row.live_at>+event.occurred_at)return
  if(run?.stage==='branch_review'&&+run.expires_at>Date.now()&&phrase!=='応募取消')return
  if(phrase==='応募取消'){
    if(run)await db.query("UPDATE recruitment_intake_run SET stage='cancelled',answers_box=NULL,last_at=$2 WHERE id=$1",[run.id,event.occurred_at])
    return
  }
  const newEntry=event.kind==='follow'||event.kind==='refollow'
  if(newEntry||phrase===intakeStart){
    if(event.kind==='follow'&&run)return // one greeting, no re-entry on redelivery
    const unblock=unblockSettings(row.live)
    if(event.kind==='refollow'){
      if(unblock.mode==='off')return
      // Unblocking is not consent to restart an explicitly stopped service.
      const {rows:[guard]}=await db.query<{following:boolean;stopped:boolean}>(`SELECT
        coalesce((SELECT following FROM channel_relationship WHERE channel_id=$1 AND user_key=$2),false) AS following,
        EXISTS(SELECT 1 FROM webhook_event e WHERE e.channel_id=$1 AND e.user_key=$2 AND e.stop_signal='all'
          AND e.occurred_at>=coalesce((SELECT notices_changed_at FROM workflow_contact WHERE channel_id=$1 AND purpose='recruitment' AND subject=$3),'-infinity')) AS stopped`,[c.id,event.user_key,subject])
      if(!guard.following||guard.stopped)return
    }
    const entry:RunProgress['entry']=event.kind==='refollow'?'refollow':!newEntry&&run&&run.stage==='invited'&&run.config_revision===row.live_revision&&+run.expires_at>Date.now()?runProgress(cfg,run).entry:'basic'
    await rememberContact(db,cfg,c,user,identity)
    const id=newId(),stage=newEntry?'invited':'consent'
    const {rows:[fresh]}=await db.query<Run>(`INSERT INTO recruitment_intake_run (id,tenant_id,store_id,channel_id,applicant_key,generation,config_revision,stage,last_at,expires_at,answers_box)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '24 hours',$10)
      ON CONFLICT(channel_id,applicant_key) DO UPDATE SET id=excluded.id,generation=excluded.generation,config_revision=excluded.config_revision,
      stage=excluded.stage,last_at=excluded.last_at,expires_at=excluded.expires_at,step=1,answers_box=excluded.answers_box RETURNING *`,
    [id,c.tenant_id,c.store_id,c.id,subject,c.generation,row.live_revision,stage,event.occurred_at,entry==='refollow'?sealProgress(cfg,id,{entry,answers:{}}):null])
    run=fresh
    await prompt(db,cfg,identity,run,stage==='invited'?intakeVariable(entry==='refollow'?unblock.greeting:row.live.greeting,{store:(await locationOf(db,c.store_id)).name}):intakeConsent(row.live))
    return
  }
  const plan=intakePlan(row.live)
  if(phrase===postQuestionStart){
    const postPlan=plan.filter(q=>q.after==='confirm'),initial=seek(postPlan,{answers:{}}),first=initial.item
    if(!first||!run||run.generation!==c.generation||run.config_revision!==row.live_revision||
      !['complete','post_question','cancelled'].includes(run.stage))return
    const target=await followupTarget(db,c,subject)
    if(!target)return
    if(run.stage==='post_question'&&+run.expires_at>Date.now()&&await currentFollowup(db,c,run,runProgress(cfg,run)))return
    const progress:RunProgress={entry:'basic',answers:{},skipped:initial.skipped,post:{id:target.id,revision:target.revision,response:target.response}}
    const {rows:[updated]}=await db.query<Run>(`UPDATE recruitment_intake_run SET stage='post_question',step=step+1,
      last_at=$2,expires_at=least(now()+interval '24 hours',$3),answers_box=$4 WHERE id=$1 RETURNING *`,
      [run.id,event.occurred_at,target.starts_at,sealProgress(cfg,run.id,progress)])
    await prompt(db,cfg,identity,updated,[...initial.prefix,first.text].join('\n\n'))
    return
  }
  if(!run||run.generation!==c.generation||run.config_revision!==row.live_revision||+run.expires_at<=Date.now()||['complete','cancelled','invited','age_review'].includes(run.stage))return
  const {rowCount}=await db.query(`SELECT 1 FROM service_delivery WHERE channel_id=$1 AND subject=$2 AND kind='intake_prompt'
    AND object_id=$3 AND object_revision=$4 AND status='accepted' AND first_attempt_at<=$5`,[c.id,subject,run.id,run.step,event.occurred_at])
  if(!rowCount)return
  const progress=runProgress(cfg,run),answers=progress.answers,messages=progress.entry==='refollow'?unblockSettings(row.live):row.live
  const post=run.stage==='post_question'
  if(post&&!await currentFollowup(db,c,run,progress))return
  const sequence=plan.filter(q=>(q.after==='confirm')===post)
  const prefix:string[]=[]
  const advance=(from?:typeof plan[number],route?:Parameters<typeof seek>[3])=>{
    const result=seek(sequence,progress,from,route)
    progress.skipped=result.skipped;prefix.push(...result.prefix)
    return result.item
  }
  const ask=(item:typeof plan[number])=>({
    stage:item.key.startsWith('extra_')?(post?'post_question':'question'):item.key,
    body:questionPrompt(item,plan,messages,{name:answers.name,store:location.name})
  })
  let stage=run.stage,body:string
  if(stage==='consent'){
    if(!['通知ありで応募','通知なしで応募'].includes(phrase!))return
    const {rowCount:submitted}=await db.query('SELECT 1 FROM workflow_response WHERE channel_id=$1 AND form_id=$2 AND subject=$3',[c.id,row.form_id,subject])
    await db.query('UPDATE workflow_contact SET notices=$3,notices_changed_at=clock_timestamp() WHERE channel_id=$1 AND purpose=\'recruitment\' AND subject=$2',
      [c.id,subject,phrase==='通知ありで応募'])
    if(submitted){
      const age=await readApplicantAge(db,cfg,{...identity,applicant_key:subject},row.form_id)
      stage='complete'
      if(age===null)body=intakeAgeReview
      else if(row.live.ageGate&&!matchesIntakeAgeGate(row.live.ageGate,age))body=row.live.ageGate.holdMessage
      else{const link=await issueInterviewLinkToken(db,cfg,c,user);body='応募情報は回答済みです。面談のご確認はこちらからお願いします。\n'+link.url}
    }else{({stage,body}=ask(advance()!))}
  }else{
    if((phrase&&keywords.includes(phrase))||(stage!=='age'&&isIntakeAgeSelection(phrase)))return
    const current=advance()
    if(!current||(current.key.startsWith('extra_')?!['question','post_question'].includes(stage):current.key!==stage))return
    const answer=normalizeAnswer(stage,stage==='age'&&isIntakeAgeSelection(phrase)?phrase!.slice('年齢選択：'.length):phrase)
    const tags=tagReferences(row.live).length?await applicantTags(db,{channel_id:c.id,applicant_key:subject}):[]
    const d=answer?takeAnswer(sequence,progress,current,answer,tags,row.live.faqs):
      decision({key:current.key,after:current.after,text:current.text},phrase!,{},tags,row.live.faqs)
    const route=d.route
    if(answer&&d.index!==undefined){
      await markPath(db,c,run,current.key,d.index)
      const tagIdentity={...identity,applicant_key:subject}
      if(route&&(route.add||route.remove)&&(await storeFeatures(db,c.store_id)).recruitment_tags_enabled){
        if(route.remove)await setScenarioTag(db,tagIdentity,route.remove,false,false,true)
        if(route.add){
          // A second flow may have been published since the intake was approved.
          const emit=route.trigger===true&&(await activeFlows(db,c.store_id,c.id)).filter(({graph:g})=>
            g.trigger==='tag_added'&&g.triggerTag===route.add&&g.purpose==='recruitment').length===1
          await setScenarioTag(db,tagIdentity,route.add,true,emit,true)
        }
      }
    }
    if(d.kind==='handoff'){
      stage='branch_review'
      progress.review=[current.text,d.reason].filter(Boolean).join(' ／ ')
      body=route?.reply||'担当者が確認します。こちらのトークでお待ちください。'
      await audit(db,c.tenant_id,c.store_id,null,'intake.branch_review',run.id)
    }else if(d.kind==='end'){
      stage='ended';body=route?.reply||'ご回答ありがとうございます。こちらでご案内を終了します。'
    }else if(d.kind==='faq'||answer&&d.kind==='retry'){
      body=(d.reply??d.reason)+'\n\n'+(progress.detail?current.routes![progress.detail.index].ask:messages[current.key as 'age'|'station'|'name']??current.text)
    }else if(!answer){
      if(stage==='age'){
        // A legacy range/back button is not valid, but switching from the old
        // UI isn't a failed attempt. Request free entry without a penalty.
        if(!isIntakeAgeSelection(phrase))progress.ageFailures=(progress.ageFailures??0)+1
        if((progress.ageFailures??0)>=2){stage='age_review';body=intakeAgeReview
          await audit(db,c.tenant_id,c.store_id,null,'intake.age_review',run.id)
        }else body=intakeAgeRetry
      }else body='80文字以内で回答してください。'
    }
    else if(d.kind==='detail'){
      body=route!.ask!
      if(route!.reply)prefix.push(route!.reply)
    }else{
      if(route?.reply)prefix.push(route.reply)
      const blocked=answers.age&&row.live.ageGate&&!matchesIntakeAgeGate(row.live.ageGate,parseReportedAge(answers.age))
      const next=blocked?undefined:advance(current,route)
      if(next&&!blocked){({stage,body}=ask(next))}
      else if(post){
        const values=sequence.filter(q=>Object.hasOwn(answers,q.key)).map(q=>({label:'面談確定後・'+q.text,value:answers[q.key]})).concat(progress.details??[])
        const response=progress.post!.response
        const saved=await db.query(`UPDATE workflow_response SET followup_box=$4
          WHERE channel_id=$1 AND subject=$2 AND id=$3 AND followup_box IS NULL`,
          [c.id,subject,response,seal(cfg,'intake-followup:'+response,JSON.stringify(values))])
        if(!saved.rowCount)return
        body=postQuestionDone;stage='complete'
      }else{
        const {rows:[form]}=await db.query<{revision:number}>('SELECT revision FROM workflow_form WHERE id=$1 AND chat_only AND published',[row.form_id])
        if(!form)return
        await submitForm(db,cfg,identity,{form:row.form_id,revision:form.revision,answers},true,{fields:intakeFields(row.live).filter(f=>Object.hasOwn(answers,f.key)||f.required),details:progress.details??[]})
        if(blocked)body=row.live.ageGate!.holdMessage
        else{
          const link=await issueInterviewLinkToken(db,cfg,c,user)
          body=(current.after==='thanks'?linkHeading:intakeVariable(messages.thanks,{name:answers.name,store:location.name}))+'\n'+link.url
        }
        stage='complete'
      }
    }
  }
  const {rows:[updated]}=await db.query<Run>(`UPDATE recruitment_intake_run SET stage=$2,step=step+1,answers_box=$3,last_at=$4
    WHERE id=$1 RETURNING *`,[run.id,stage,['complete','ended'].includes(stage)?null:sealProgress(cfg,run.id,progress),event.occurred_at])
  await prompt(db,cfg,identity,updated,[...prefix,body].join('\n\n'))
}
async function prompt(db:DB,cfg:Config,identity:WorkflowSubject,run:Run,body:string){
  await queueService(db,cfg,identity,{kind:'intake_prompt',object:run.id,revision:run.step,due:new Date(),expiry:new Date(Math.min(+run.expires_at,Date.now()+10*60000)),body})
}
export async function intakePromptLive(db:DB,cfg:Config,c:Channel,userKey:string,job:{subject:string;object_id:string;object_revision:number}){
  const row=await activeIntake(db,c)
  if(!row||!await intakeDispatchReady(db,c,cfg,userKey))return undefined
  const run=(await db.query<Run>(`SELECT * FROM recruitment_intake_run WHERE channel_id=$1 AND applicant_key=$2 AND id=$3
    AND step=$4 AND generation=$5 AND stage<>'cancelled' AND expires_at>now()`,
  [c.id,job.subject,job.object_id,job.object_revision,c.generation])).rows[0]
  if(run?.stage==='post_question'&&!await currentFollowup(db,c,run,runProgress(cfg,run)))return undefined
  if(!run)return undefined
  const version=await pinned(db,row,run.config_revision)
  if(!version)return undefined
  const progress=runProgress(cfg,run)
  const current=seek(intakePlan(version.live).filter(q=>(q.after==='confirm')===!!progress.post),progress).item
  const choices=['question','post_question'].includes(run.stage)&&!progress.detail?current?.choices:undefined
  return {...run,choices}
}
