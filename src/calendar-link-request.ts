import {z} from 'zod'
import {type Actor,type Config,type DB,Fault,audit,digest,email,forbidden,opaque,scope,seal,token,unseal,tx} from './core.js'
import {lockDispatch} from './dispatch-lock.js'
import {calendarRecord,managedCalendarRecord,linkDelegatedCalendar,linkEventsCalendar,type CalendarChoice,type InterviewGoogle} from './interview-availability.js'
import {requireFeature,storeFeatures} from './store-features.js'
import {queueGoogleSync} from './interview-hosts.js'
import type pg from 'pg'

export const calendarRequestPath='/calendar-connect/'
export const calendarRequestInput=z.strictObject({email,want_write:z.boolean()})
export const calendarRequestToken=z.strictObject({token:opaque})
export const calendarRequestReturn=z.strictObject({state:opaque,code:z.string().min(1).max(4096)})
export const calendarRequestChoice=z.strictObject({choice:z.number().int().min(0).max(1999)})
type RequestRow={store_id:string;tenant_id:string;issuer_id:string;expected_email:string;want_write:boolean;oauth_events:boolean;baseline:string;status:string;token_box:string|null;created_at:Date;expires_at:Date;attempt_expires_at:Date|null;verifier_box:string|null;pending_box:string|null;completed_at:Date|null}
type Route={store_id:string;tenant_id:string;token_hash:string;state_hash:string|null;browser_hash:string|null}
type Pending={refresh:string;calendars:CalendarChoice[]}
const invalid=()=>new Fault(410,'CALENDAR_REQUEST_EXPIRED','連携依頼の期限が切れたか、使用済みです。管理会社に新しいリンクを依頼してください。')
const changed=()=>new Fault(409,'CALENDAR_REQUEST_CHANGED','管理会社が連携設定を変更しました。新しい依頼リンクを受け取ってください。')
const context=(r:{tenant_id:string;store_id:string},key:string)=>'calendar-request:'+r.tenant_id+':'+r.store_id+':'+key
const mask=(value:string)=>value.replace(/^([^@])[^@]*@/,'$1***@')
const active=(r:RequestRow)=>['waiting','authorizing','choosing'].includes(r.status)&&+r.expires_at>Date.now()
const validAttempt=(r:RequestRow)=>active(r)&&!!r.attempt_expires_at&&+r.attempt_expires_at>Date.now()
async function row(db:DB,store:string,lock=false){
  return (await db.query<RequestRow>('SELECT * FROM calendar_link_request WHERE store_id=$1'+(lock?' FOR UPDATE':''),[store])).rows[0]
}
async function baseline(db:DB,store:string,google:InterviewGoogle){
  const managed=await managedCalendarRecord(db,store),credential=await calendarRecord(db,store),features=await storeFeatures(db,store)
  return digest(JSON.stringify({managed,credential,legacy:google.sharedCalendar(store),enabled:features.google_calendar_enabled,write:features.google_write_enabled}))
}
async function assertIssuer(db:DB,r:RequestRow){
  // A delegated request cannot outlive the issuing master's management rights.
  const {rowCount}=await db.query(`SELECT 1 FROM staff f WHERE f.id=$1 AND f.tenant_id=$2 AND f.role='admin'
    AND f.disabled_at IS NULL AND (f.platform_actor OR (f.password_hash IS NOT NULL AND EXISTS
    (SELECT 1 FROM tenant_master m WHERE m.tenant_id=f.tenant_id AND f.id IN (m.staff_id,m.co_staff_id,m.third_staff_id))))`,[r.issuer_id,r.tenant_id])
  if(!rowCount)throw invalid()
}
async function details(db:DB,r:RequestRow){
  const {rows:[s]}=await db.query<{name:string}>('SELECT name FROM store WHERE id=$1',[r.store_id])
  if(!s)throw invalid()
  return {store_name:s.name,account_hint:mask(r.expected_email),want_write:r.want_write,oauth_events:r.oauth_events,expires_at:r.expires_at}
}
async function verifyCurrent(db:DB,r:RequestRow,google:InterviewGoogle){
  await assertIssuer(db,r)
  await requireFeature(db,r.store_id,'google_calendar_enabled')
  if((r.oauth_events?!google.eventsOAuth?.allows(r.store_id):!google.configured||!google.canManageLink(r.store_id))||r.baseline!==await baseline(db,r.store_id,google))throw changed()
}
export async function calendarRequestStatus(db:DB,cfg:Config,actor:Actor,store:string){
  if(actor.role!=='admin')throw forbidden()
  const r=await row(db,store)
  if(!r)return null
  return {status:active(r)?(r.attempt_expires_at&&+r.attempt_expires_at<=Date.now()?'waiting':r.status):r.status==='completed'||r.status==='revoked'?r.status:'expired',
    email:r.expected_email,want_write:r.want_write,oauth_events:r.oauth_events,expires_at:r.expires_at,completed_at:r.completed_at,
    url:active(r)&&r.token_box?cfg.origin+calendarRequestPath+'#'+unseal(cfg,context(r,'token'),r.token_box):null}
}
export async function issueCalendarRequest(db:DB,cfg:Config,actor:Actor,store:string,google:InterviewGoogle,input:z.infer<typeof calendarRequestInput>){
  if(actor.role!=='admin')throw forbidden()
  await lockDispatch(db,actor.tenant_id)
  await requireFeature(db,store,'google_calendar_enabled')
  const current=await calendarRecord(db,store)
  const raw=token(),r={tenant_id:actor.tenant_id,store_id:store}
  const previous=await managedCalendarRecord(db,store)
  const wantWrite=input.want_write||!!previous?.write_granted||!!current?.write_granted
  const eventsMode=wantWrite&&!!google.eventsOAuth?.allows(store)
  if(!eventsMode&&(!google.configured||!google.canManageLink(store)))throw new Fault(409,'GOOGLE_UNAVAILABLE','この店舗ではGoogleの連携依頼を発行できません。')
  if(current?.write_granted&&!eventsMode)throw new Fault(409,'GOOGLE_SHARED_CALENDAR','従来の書き込み連携は管理画面からご確認ください。')
  await db.query('DELETE FROM calendar_link_request_route WHERE store_id=$1',[store])
  const {rows:[saved]}=await db.query<RequestRow>(`INSERT INTO calendar_link_request(store_id,tenant_id,issuer_id,expected_email,token_box,want_write,baseline,oauth_events,status,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'waiting',clock_timestamp()+interval '24 hours')
    ON CONFLICT(store_id) DO UPDATE SET issuer_id=excluded.issuer_id,expected_email=excluded.expected_email,
      token_box=excluded.token_box,want_write=excluded.want_write,baseline=excluded.baseline,oauth_events=excluded.oauth_events,status='waiting',
      created_at=clock_timestamp(),expires_at=excluded.expires_at,attempt_expires_at=NULL,verifier_box=NULL,pending_box=NULL,completed_at=NULL
    RETURNING *`,[store,actor.tenant_id,actor.id,input.email,seal(cfg,context(r,'token'),raw),wantWrite,await baseline(db,store,google),eventsMode])
  await db.query('INSERT INTO calendar_link_request_route(store_id,tenant_id,token_hash,expires_at) VALUES($1,$2,$3,$4)',[store,actor.tenant_id,digest(raw),saved.expires_at])
  await audit(db,actor.tenant_id,store,actor.id,'interview.google.request.issued',store)
  return calendarRequestStatus(db,cfg,actor,store)
}
export async function revokeCalendarRequest(db:DB,actor:Actor,store:string){
  if(actor.role!=='admin')throw forbidden()
  await lockDispatch(db,actor.tenant_id)
  await db.query('DELETE FROM calendar_link_request_route WHERE store_id=$1',[store])
  await db.query(`UPDATE calendar_link_request SET status='revoked',token_box=NULL,verifier_box=NULL,pending_box=NULL,attempt_expires_at=NULL
     WHERE store_id=$1 AND status IN ('waiting','authorizing','choosing')`,[store])
  await audit(db,actor.tenant_id,store,actor.id,'interview.google.request.revoked',store)
  return {revoked:true}
}
// Route on a hashed capability before setting RLS. Recheck under the same
// dispatch lock used by all calendar changes, including issuance/revocation.
async function lookup(db:DB,field:'token_hash'|'state_hash'|'browser_hash',value:string,lock=true){
  const hash=digest(value)
  const query='SELECT * FROM calendar_link_request_route WHERE '+field+'=$1 AND expires_at>clock_timestamp()'
  const {rows:[route]}=await db.query<Route>(query,[hash])
  if(!route)throw invalid()
  await scope(db,route.tenant_id,route.store_id)
  if(lock)await lockDispatch(db,route.tenant_id)
  const {rows:[fresh]}=await db.query<Route>(query,[hash])
  if(!fresh||fresh.store_id!==route.store_id||fresh.tenant_id!==route.tenant_id)throw invalid()
  const r=await row(db,route.store_id,lock)
  if(!r||!active(r))throw invalid()
  return {r,route:fresh}
}
export async function readCalendarRequest(db:DB,google:InterviewGoogle,raw:string){
  const {r}=await lookup(db,'token_hash',raw,false)
  await verifyCurrent(db,r,google)
  return details(db,r)
}
export async function startCalendarRequest(db:DB,cfg:Config,google:InterviewGoogle,raw:string){
  const {r}=await lookup(db,'token_hash',raw)
  await verifyCurrent(db,r,google)
  const state=token(),verifier=token(),browser=token()
  const url=r.oauth_events?google.eventsOAuth!.authorization('request.'+state,verifier):google.delegatedAuthorization(state,verifier)
  const {rows:[updated]}=await db.query<RequestRow>(`UPDATE calendar_link_request SET status='authorizing',
    verifier_box=$2,pending_box=NULL,attempt_expires_at=least(expires_at,clock_timestamp()+interval '10 minutes')
    WHERE store_id=$1 RETURNING *`,[r.store_id,seal(cfg,context(r,'verifier'),verifier)])
  await db.query(`UPDATE calendar_link_request_route SET state_hash=$2,browser_hash=$3,attempt_expires_at=$4 WHERE store_id=$1`,
    [r.store_id,digest(state),digest(browser),updated.attempt_expires_at])
  return {url,browser}
}
export async function claimCalendarRequest(db:DB,cfg:Config,google:InterviewGoogle,state:string,browser:string){
  const {r,route}=await lookup(db,'state_hash',state)
  if(route.browser_hash!==digest(browser)||!validAttempt(r)||r.status!=='authorizing'||!r.verifier_box)throw invalid()
  await verifyCurrent(db,r,google)
  const verifier=unseal(cfg,context(r,'verifier'),r.verifier_box)
  // A Google authorization code is accepted once; retries require starting
  // the explicit authorization again using the still-valid invitation.
  await db.query('UPDATE calendar_link_request SET verifier_box=NULL WHERE store_id=$1',[r.store_id])
  return {verifier,expected:r.expected_email,oauth_events:r.oauth_events}
}
export async function finishCalendarRequestDiscovery(db:DB,cfg:Config,google:InterviewGoogle,state:string,browser:string,pending:Pending){
  const {r,route}=await lookup(db,'state_hash',state)
  if(route.browser_hash!==digest(browser)||!validAttempt(r)||r.status!=='authorizing'||r.verifier_box)throw invalid()
  await verifyCurrent(db,r,google)
  const {rows:[updated]}=await db.query<RequestRow>(`UPDATE calendar_link_request SET status='choosing',pending_box=$2,
    attempt_expires_at=least(expires_at,clock_timestamp()+interval '10 minutes') WHERE store_id=$1 RETURNING *`,
    [r.store_id,seal(cfg,context(r,'pending'),JSON.stringify(pending))])
  await db.query('UPDATE calendar_link_request_route SET state_hash=NULL,attempt_expires_at=$2 WHERE store_id=$1',[r.store_id,updated.attempt_expires_at])
  return pickerInfo(db,google,r,pending)
}
async function pickerInfo(db:DB,google:InterviewGoogle,r:RequestRow,pending:Pending){
  return {...await details(db,r),account:google.managedAccount,calendars:pending.calendars.map((c,i)=>({choice:i,id:c.id,name:c.name,primary:!!c.primary}))}
}
export async function readCalendarPicker(db:DB,cfg:Config,google:InterviewGoogle,browser:string){
  const {r}=await lookup(db,'browser_hash',browser,false)
  if(!validAttempt(r)||r.status!=='choosing'||!r.pending_box)throw invalid()
  await verifyCurrent(db,r,google)
  return pickerInfo(db,google,r,JSON.parse(unseal(cfg,context(r,'pending'),r.pending_box)) as Pending)
}
export async function completeCalendarRequest(db:DB,cfg:Config,google:InterviewGoogle,browser:string,choice:number){
  const {r}=await lookup(db,'browser_hash',browser)
  if(!validAttempt(r)||r.status!=='choosing'||!r.pending_box)throw invalid()
  await verifyCurrent(db,r,google)
  const pending=JSON.parse(unseal(cfg,context(r,'pending'),r.pending_box)) as Pending
  const calendar=pending.calendars[choice]
  if(!calendar||!calendar.can_share)throw invalid()
  const actor:Actor={id:r.issuer_id,tenant_id:r.tenant_id,role:'admin',email:''}
  // The recipient cannot select another store or submit arbitrary calendar IDs.
  const result=r.oauth_events?await linkEventsCalendar(db,actor,r.store_id,calendar.id,pending.refresh,google):await linkDelegatedCalendar(db,cfg,actor,r.store_id,calendar.id,pending.refresh,google,r.want_write)
  if(result.write_granted)await queueGoogleSync(db,r.store_id)
  await db.query(`UPDATE calendar_link_request SET status='completed',completed_at=clock_timestamp(),
    token_box=NULL,verifier_box=NULL,pending_box=NULL,attempt_expires_at=NULL WHERE store_id=$1`,[r.store_id])
  await db.query('DELETE FROM calendar_link_request_route WHERE store_id=$1',[r.store_id])
  return {connected:true,write_granted:result.write_granted}
}
export function calendarRequestCookie(cfg:Config,browser=''){
  return 'night_calendar_request='+browser+'; Path=/api/v1/calendar-connect; HttpOnly; SameSite=Lax; Max-Age='+(browser?'1800':'0')+(cfg.origin.startsWith('https:')?'; Secure':'')
}
export async function expireCalendarRequests(pool:pg.Pool){
  // Clear unused OAuth refresh data without touching connected calendars.
  const {rows}=await pool.query<Route>(`SELECT * FROM calendar_link_request_route
    WHERE expires_at<=clock_timestamp() OR attempt_expires_at<=clock_timestamp() LIMIT 50`)
  for(const route of rows)await tx(pool,async db=>{
    await scope(db,route.tenant_id,route.store_id)
    await lockDispatch(db,route.tenant_id)
    const r=await row(db,route.store_id,true)
    if(!r)return
    if(+r.expires_at<=Date.now()){
      await db.query(`UPDATE calendar_link_request SET status='expired',token_box=NULL,verifier_box=NULL,pending_box=NULL,attempt_expires_at=NULL WHERE store_id=$1`,[r.store_id])
      await db.query('DELETE FROM calendar_link_request_route WHERE store_id=$1',[r.store_id])
    }else if(r.attempt_expires_at&&+r.attempt_expires_at<=Date.now()){
      await db.query(`UPDATE calendar_link_request SET status='waiting',verifier_box=NULL,pending_box=NULL,attempt_expires_at=NULL WHERE store_id=$1`,[r.store_id])
      await db.query('UPDATE calendar_link_request_route SET state_hash=NULL,browser_hash=NULL,attempt_expires_at=NULL WHERE store_id=$1',[r.store_id])
    }
  })
}
