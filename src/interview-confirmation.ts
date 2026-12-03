import {z} from 'zod'
import {audit, Fault, newId, seal, unseal, type Config, type DB, type Actor} from './core.js'
import {channel, type Channel} from './line.js'
import {interviewLinkEligible,issueManageInterviewLink} from './interview-link.js'
import {confirmInterview, updateInterview, interviewCreate, interviewChange, recruitmentSubject, type Applicant} from './interviews.js'
import {queueService} from './service-delivery.js'
import {lockDispatch} from './dispatch-lock.js'
import {locationOf} from './automation.js'
import {type InterviewGoogle} from './interview-availability.js'

type Payload={action:'book',input:z.infer<typeof interviewCreate>}|{action:'reschedule'|'cancel',booking:string,input:z.infer<typeof interviewChange>}
type Pending=Applicant & {id:string; user_key:string; generation:number; link_token_hash:string; action:Payload['action']; payload_box:string|null; state:string; expires_at:Date}
const unavailable=()=>new Fault(409,'INTERVIEW_REQUEST_UNAVAILABLE','LINEから面談予約リンクを再発行してください。')
const blocked=()=>new Fault(409,'INTERVIEW_BOOKING_RESTRICTED','新規予約・日程変更は店舗へお問い合わせください。確定済み面談の取消は可能です。')
const limited=()=>new Fault(429,'INTERVIEW_REQUEST_LIMIT','確認の送信回数が上限に達しました。少し待つか店舗へお問い合わせください。')
async function restriction(db:DB,a:Applicant){
  const {rows:[r]}=await db.query<{blocked_at:Date|null}>('SELECT blocked_at FROM interview_abuse_control WHERE channel_id=$1 AND applicant_key=$2',[a.channel_id,a.applicant_key])
  return !!r?.blocked_at
}
async function validLink(db:DB,cfg:Config,a:Applicant, c:Channel){
  const {rows:[link]}=await db.query<{user_key:string;booking_id:string|null}>(`SELECT user_key,booking_id FROM interview_link_token
    WHERE token_hash=$1 AND channel_id=$2 AND applicant_key=$3 AND generation=$4 AND revoked_at IS NULL AND used_at IS NULL AND expires_at>now()`,[a.link_token_hash,c.id,a.applicant_key,c.generation])
  if(!link||!await interviewLinkEligible(db,cfg,c,c.generation,link.user_key,true))throw unavailable()
  return link
}
async function timeLabel(db:DB,a:Applicant,p:Payload){
  const {rows:[active]}=await db.query<{id:string;revision:number;starts_at:Date}>(`SELECT b.id,b.revision,s.starts_at FROM interview_booking b JOIN interview_slot s ON s.id=b.slot_id
    WHERE b.channel_id=$1 AND b.applicant_key=$2 AND b.status='confirmed' AND s.starts_at>now()`,[a.channel_id,a.applicant_key])
  if(p.action==='book'&&active)throw new Fault(409,'INTERVIEW_ALREADY_BOOKED','確定済みの面談があります。日程変更・取消をご利用ください。')
  if(p.action!=='book'&&(!active||active.id!==p.booking||active.revision!==p.input.revision))throw unavailable()
  const {rows:[slot]}=p.action==='cancel'?{rows:[active]}:await db.query<{starts_at:Date}>(`SELECT starts_at FROM interview_slot s
    WHERE s.id=$1 AND s.channel_id=$2 AND s.method='onsite' AND s.published AND s.starts_at>now()
    AND NOT EXISTS(SELECT 1 FROM interview_booking b WHERE b.slot_id=s.id AND b.status='confirmed')`,[(p.input as {slot:string}).slot,a.channel_id])
  if(!slot)throw new Fault(409,'INTERVIEW_SLOT_TAKEN','この枠は予約できなくなりました。空き枠を選び直してください。')
  const {rows:[loc]}=await db.query<{timezone:string}>('SELECT timezone FROM store WHERE id=$1',[a.store_id])
  return new Intl.DateTimeFormat('ja-JP',{timeZone:loc.timezone,year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(slot.starts_at)
}
export async function requestInterviewAction(db:DB,cfg:Config,a:Applicant,p:Payload){
  const c=await channel(db,a.channel_id)
  const link=await validLink(db,cfg,a,c)
  if(p.action!=='cancel'&&await restriction(db,a))throw blocked()
  const when=await timeLabel(db,a,p)
  const ref=link.booking_id
  if(p.action!=='book'&&ref&&p.booking!==ref)throw unavailable()
  const {rows:[pending]}=await db.query<Pending>('SELECT * FROM interview_line_request WHERE channel_id=$1 AND applicant_key=$2 AND state=\'pending\'',[a.channel_id,a.applicant_key])
  const {rows:[priorDelivery]}=pending?await db.query<{status:string}>("SELECT status FROM service_delivery WHERE channel_id=$1 AND object_id=$2 AND kind='interview_request'",[a.channel_id,pending.id]):{rows:[]}
  if(pending&&+pending.expires_at>Date.now()&&pending.link_token_hash===a.link_token_hash&&!['failed','cancelled'].includes(priorDelivery?.status??'')){
    // Do not replace a live request or send a second prompt. The LINE owner may reject it.
    if(pending.payload_box&&JSON.stringify(JSON.parse(unseal(cfg,'interview-request:'+pending.id,pending.payload_box)))===JSON.stringify(p))
      return {pending:true,id:pending.id,expires_at:pending.expires_at}
    throw new Fault(409,'INTERVIEW_REQUEST_PENDING','LINEに送った確認を確定または拒否してから、もう一度お試しください。')
  }
  if(pending)await db.query("UPDATE interview_line_request SET state='expired',payload_box=NULL,resolved_at=now() WHERE id=$1",[pending.id])
  const {rows:[rate]}=await db.query<{minute:number;daily:number}>(`SELECT count(*) FILTER(WHERE created_at>now()-interval '1 minute')::int AS minute,
    count(*) FILTER(WHERE created_at>now()-interval '24 hours' AND action<>'cancel')::int AS daily
    FROM interview_line_request WHERE channel_id=$1 AND applicant_key=$2`,[a.channel_id,a.applicant_key])
  // Cancellation remains available even after reaching the daily new-booking limit.
  if(rate.minute>0||(p.action!=='cancel'&&rate.daily>=5))throw limited()
  const id=newId(), expires=new Date(Date.now()+10*60000)
  await db.query(`INSERT INTO interview_line_request(id,tenant_id,store_id,channel_id,applicant_key,user_key,generation,link_token_hash,action,payload_box,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[id,a.tenant_id,a.store_id,a.channel_id,a.applicant_key,link.user_key,c.generation,a.link_token_hash,p.action,seal(cfg,'interview-request:'+id,JSON.stringify(p)),expires])
  const purpose=p.action==='book'?'面談予約':p.action==='reschedule'?'日程変更':'面談取消'
  const name=p.action==='book'?'\nお名前: '+p.input.name.replace(/[\r\n\t]/g,' ').slice(0,40):''
  await queueService(db,cfg,recruitmentSubject(a),{kind:'interview_request',object:id,revision:1,due:new Date(),expiry:expires,
    body:purpose+'の確認\n'+when+'（対面）'+name+'\n10分以内に確認してください。心当たりがなければ拒否してください。'})
  return {pending:true,id,expires_at:expires}
}
export async function requestStatus(db:DB,a:Applicant,id:string){
  const {rows:[r]}=await db.query<{state:string;expires_at:Date;delivery:string|null;valid:boolean}>(`SELECT r.state,r.expires_at,d.status AS delivery,(t.revoked_at IS NULL AND t.used_at IS NULL AND t.expires_at>now()) AS valid FROM interview_line_request r JOIN interview_link_token t ON t.token_hash=r.link_token_hash
    LEFT JOIN service_delivery d ON d.object_id=r.id AND d.kind='interview_request' AND d.channel_id=r.channel_id
    WHERE r.id=$1 AND r.channel_id=$2 AND r.applicant_key=$3 AND r.link_token_hash=$4`,[id,a.channel_id,a.applicant_key,a.link_token_hash])
  if(!r)throw unavailable()
  return {state:r.state==='pending'?((+r.expires_at<=Date.now()||!r.valid)?'expired':r.delivery==='failed'||r.delivery==='cancelled'?'failed':'pending'):r.state,expires_at:r.expires_at}
}
async function recordChange(db:DB,cfg:Config,a:Applicant,p:Payload){
  if(p.action==='book')return
  await db.query('INSERT INTO interview_abuse_event(id,tenant_id,store_id,channel_id,applicant_key,action) VALUES($1,$2,$3,$4,$5,$6)',[newId(),a.tenant_id,a.store_id,a.channel_id,a.applicant_key,p.action])
  const {rows:[r]}=await db.query<{count:number}>("SELECT count(*)::int AS count FROM interview_abuse_event WHERE channel_id=$1 AND applicant_key=$2 AND created_at>now()-interval '24 hours'",[a.channel_id,a.applicant_key])
  if(r.count>=3){
    const flagged=await db.query(`INSERT INTO interview_abuse_control(tenant_id,store_id,channel_id,applicant_key,flagged_at) VALUES($1,$2,$3,$4,now())
      ON CONFLICT(channel_id,applicant_key) DO UPDATE SET flagged_at=coalesce(interview_abuse_control.flagged_at,now())`,[a.tenant_id,a.store_id,a.channel_id,a.applicant_key])
    if(flagged.rowCount)await audit(db,a.tenant_id,a.store_id,null,'interview.abuse_flag',a.channel_id,null,{count:r.count})
  }
}
export async function handleInterviewAction(db:DB,cfg:Config,c:Channel,event:{generation:number;user_key:string|null;interview_request_id:string|null;action:string;occurred_at:Date},google:InterviewGoogle){
  if(!event.user_key||!event.interview_request_id||event.generation!==c.generation)return
  const {rows:[r]}=await db.query<Pending>(`SELECT * FROM interview_line_request WHERE id=$1 AND channel_id=$2 AND user_key=$3 AND generation=$4 AND created_at<=$5 FOR UPDATE`,[event.interview_request_id,c.id,event.user_key,c.generation,event.occurred_at])
  if(!r||r.state!=='pending'||!r.payload_box)return
  let state='failed', body='予約は成立していません。LINEで「面談予約」と送信し、もう一度お試しください。'
  if(+r.expires_at<=Date.now()){state='expired';body='確認期限が切れました。予約は成立していません。LINEで「面談予約」と送信してやり直してください。'}
  else if(event.action==='interview_request_reject'){state='rejected';body='確認を拒否しました。予約・日程は変更されていません。'}
  else{
    await db.query('SAVEPOINT interview_action')
    try{
      const link=await validLink(db,cfg,r,c)
      if(link.user_key!==event.user_key)throw unavailable()
      const p=JSON.parse(unseal(cfg,'interview-request:'+r.id,r.payload_box)) as Payload
      if(p.action!=='cancel'&&await restriction(db,r))throw blocked()
      const loc=await locationOf(db,c.store_id)
      if(!loc.contract_active||!loc.eligible_at)throw unavailable()
      const result=p.action==='book'?await confirmInterview(db,cfg,r,interviewCreate.parse(p.input),google):
        await updateInterview(db,cfg,r,p.booking,interviewChange.parse(p.input),google)
      await recordChange(db,cfg,r,p)
      state='confirmed'
      const label=p.action==='book'?'面談予約が確定しました。':p.action==='reschedule'?'面談の日程を変更しました。':'面談を取り消しました。'
      body=label+'\n'+new Intl.DateTimeFormat('ja-JP',{timeZone:loc.timezone,year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(result.starts_at)+'（対面）\n予約の確認・変更・取消は「面談予約」と送信してください。'
      // The existing opted-in confirmation is the authoritative success message when queued.
      if(p.action!=='cancel'){
        const {rowCount}=await db.query("SELECT 1 FROM service_delivery WHERE channel_id=$1 AND object_id=$2 AND object_revision=$3 AND kind='interview_confirm' AND status IN ('queued','submitting','accepted')",[c.id,result.id,result.revision])
        if(rowCount)body=''
        else {const url=await issueManageInterviewLink(db,cfg,recruitmentSubject(r),result.id);if(url)body+='\n'+url}
      }
      await db.query('RELEASE SAVEPOINT interview_action')
    }catch(error){
      await db.query('ROLLBACK TO SAVEPOINT interview_action')
      await db.query('RELEASE SAVEPOINT interview_action')
      if(!(error instanceof Fault))throw error
      body='手続きは成立していません。'+error.message
    }
  }
  await db.query('UPDATE interview_line_request SET state=$2,payload_box=NULL,resolved_at=now() WHERE id=$1',[r.id,state])
  if(body)await queueService(db,cfg,recruitmentSubject(r),{kind:'interview_request_result',object:r.id,revision:1,due:new Date(),expiry:new Date(Date.now()+10*60000),body})
}
export async function interviewAbuseOverview(db:DB,store:string){
  return (await db.query(`SELECT a.channel_id,a.applicant_key,a.flagged_at,a.blocked_at,c.label AS channel_label,
    (SELECT applicant_name FROM interview_booking b WHERE b.channel_id=a.channel_id AND b.applicant_key=a.applicant_key ORDER BY b.updated_at DESC LIMIT 1) AS name,
    (SELECT count(*)::int FROM interview_abuse_event e WHERE e.channel_id=a.channel_id AND e.applicant_key=a.applicant_key AND e.created_at>now()-interval '24 hours') AS changes
    FROM interview_abuse_control a JOIN channel c ON c.id=a.channel_id WHERE a.store_id=$1 AND (a.flagged_at IS NOT NULL OR a.blocked_at IS NOT NULL)
    ORDER BY a.flagged_at DESC NULLS LAST LIMIT 100`,[store])).rows
}
export async function setInterviewRestriction(db:DB,actor:Actor,store:string,connection:string,applicant:string,block:boolean){
  if(!['admin','manager'].includes(actor.role))throw new Fault(403,'FORBIDDEN','管理者権限が必要です。')
  await lockDispatch(db,actor.tenant_id)
  const {rowCount}=await db.query(`INSERT INTO interview_abuse_control(tenant_id,store_id,channel_id,applicant_key,blocked_at)
    SELECT c.tenant_id,c.store_id,c.channel_id,c.subject,CASE WHEN $4 THEN now() ELSE NULL END FROM workflow_contact c
    WHERE c.store_id=$1 AND c.channel_id=$2 AND c.subject=$3 AND c.purpose='recruitment'
    ON CONFLICT(channel_id,applicant_key) DO UPDATE SET blocked_at=excluded.blocked_at,
      flagged_at=CASE WHEN $4 THEN interview_abuse_control.flagged_at ELSE NULL END`,[store,connection,applicant,block])
  if(!rowCount)throw unavailable()
  await audit(db,actor.tenant_id,store,actor.id,'interview.abuse_restriction',connection,null,{blocked:block})
  return {blocked:block}
}
