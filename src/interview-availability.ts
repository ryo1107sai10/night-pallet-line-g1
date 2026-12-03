import {GoogleEventsOAuth,googleEventsFromEnvironment,oauthEventsMarker} from './google-events-oauth.js'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { audit, digest, Fault, forbidden, missing, newId, once, opaque, seal, token, unseal,
  type Actor, type Config, type DB } from './core.js'
import { lockDispatch } from './dispatch-lock.js'
import { requireFeature, storeFeatures } from './store-features.js'

const scope='https://www.googleapis.com/auth/calendar.events.freebusy'
const aclScope='https://www.googleapis.com/auth/calendar.acls.readonly'
const writeScope='https://www.googleapis.com/auth/calendar.events'
const listScope='https://www.googleapis.com/auth/calendar.calendarlist.readonly'
// Internal sentinel, never accepted by the public calendar ID schemas.
export const calendarDiscoveryMarker='__discover_shared_calendars__'
const timestamp=z.iso.datetime({offset:true})
export const calendarID=z.string().trim().max(250).regex(/^(?:primary|[A-Za-z0-9._+%#-]+@[A-Za-z0-9.-]+)$/)
const groupCalendarID=/^[a-z0-9._+%#-]+@group\.calendar\.google\.com$/
const managedCalendarID=z.string().trim().toLowerCase().max(250).regex(/^[a-z0-9._+%#-]+@[a-z0-9][a-z0-9.-]*[a-z0-9]$/)
export const managedCalendarInput=z.strictObject({
  calendar_id:managedCalendarID,
  primary_selection:z.string().min(40).max(2048).regex(/^[A-Za-z0-9_-]+$/).optional(),
})
export type CalendarChoice={id:string;name:string;can_share:boolean;primary?:true}
const primarySelectionContext=(actor:Actor,store:string)=>'calendar-primary-selection:'+actor.tenant_id+':'+store+':'+actor.id
const primarySelectionTTL=60*60*1000
const primarySelectionRequired=()=>new Fault(422,'GOOGLE_PRIMARY_SELECTION','メインカレンダーは「Googleからカレンダーを選ぶ」で対象アカウントを選択してから連携してください。')
function primarySelection(cfg:Config,actor:Actor,store:string,id:string){
  return seal(cfg,primarySelectionContext(actor,store),JSON.stringify({id,expires:Date.now()+primarySelectionTTL}))
}
function verifyPrimarySelection(cfg:Config,actor:Actor,store:string,id:string,proof: string|undefined){
  if(!proof)throw primarySelectionRequired()
  try{
    const {id:chosen,expires}=z.strictObject({id:managedCalendarID,expires:z.number().int()}).parse(JSON.parse(unseal(cfg,primarySelectionContext(actor,store),proof)))
    if(chosen===id&&expires>Date.now()&&expires<=Date.now()+primarySelectionTTL)return
  }catch{/* Do not distinguish invalid, expired and another actor’s selection. */}
  throw primarySelectionRequired()
}
export const googleCalendarInput=z.strictObject({calendar_id:calendarID})
export const googleCalendarReturn=z.strictObject({state:opaque,code:z.string().min(1).max(4096)})
export const blockInput=z.strictObject({starts_at:timestamp,ends_at:timestamp,note:z.string().trim().max(120)})
type GoogleSetup={clientId:string;secret:string}
const serviceAccount=z.string().regex(/^[a-z][a-z0-9-]*@[a-z0-9-]+\.iam\.gserviceaccount\.com$/)
const sharedCalendarSettings=z.object({store:z.uuid(),calendar:calendarID.refine(id=>id!=='primary'),account:serviceAccount})
type SharedCalendar=z.infer<typeof sharedCalendarSettings>
export type CalendarCredential={calendar_id:string;refresh_box:string;tenant_id:string;store_id:string;write_granted:boolean;oauth_events?:boolean;linked_by?:string|null;reconnect_required_at?:Date|null}
export type Interval={starts_at:Date;ends_at:Date}
const boxContext=(tenant:string, store:string)=>'interview-google:'+tenant+':'+store
export const overlaps=(a:Interval,b:Interval)=>+a.starts_at<+b.ends_at && +a.ends_at>+b.starts_at
const unavailable=()=>new Fault(503,'GOOGLE_UNAVAILABLE','Googleカレンダーの空き状況を確認できません。時間をおいてお試しください。',true)
const invalidState=()=>new Fault(409,'GOOGLE_STATE','連携の有効期限が切れました。管理画面からやり直してください。')
// Expected integration failures are not failures of the booking management
// screen itself. Affected slots remain closed; cancellation/history remain usable.
export const isGoogleAvailabilityFailure=(error:unknown):error is Fault=>
  error instanceof Fault&&['GOOGLE_UNAVAILABLE','GOOGLE_RECONNECT_REQUIRED','GOOGLE_CALENDAR_MISMATCH'].includes(error.code)

const day=86400000

export class InterviewGoogle {
  private readonly redirect:string
  private readonly recent=new Map<string,{access:string;expires:number}>()
  private readonly sharedTokens=new Map<string,{access:string;expires:number}>()
  private readonly sharedCalendars:Map<string,SharedCalendar>
  constructor(private readonly cfg:Config, private readonly settings?:GoogleSetup, private readonly request=fetch,
    shared:SharedCalendar|SharedCalendar[]=[],readonly managedAccount?:string,readonly userOAuthWriteAllowed=true,readonly eventsOAuth?:GoogleEventsOAuth){
    this.redirect=cfg.origin+'/interview/google-return.html'
    const entries=Array.isArray(shared)?shared:[shared]
    this.sharedCalendars=new Map(entries.map(entry=>[entry.store,entry]))
    if(this.sharedCalendars.size!==entries.length||new Set(entries.map(entry=>entry.calendar)).size!==entries.length){
      throw new Error('Shared calendars must be assigned to distinct stores.')
    }
  }
  get configured(){return !!this.settings && new URL(this.cfg.origin).protocol==='https:'}

  sharedCalendar(store:string){return this.sharedCalendars.get(store)?.calendar}

  canManageLink(store:string){
    const legacy=this.sharedCalendars.get(store)
    return !!this.managedAccount&&(!legacy||legacy.account===this.managedAccount)
  }

  legacyCalendarOwner(calendar:string){
    return [...this.sharedCalendars.values()].find(entry=>entry.calendar.toLowerCase()===calendar.toLowerCase())?.store
  }

  async sharedBusy(store:string,range:Interval,calendar:string){
    const shared=this.sharedCalendars.get(store)
    if(!shared || calendar!==shared.calendar)throw unavailable()
    return this.accountBusy(shared.account,calendar,range)
  }

  async managedBusy(calendar:string,range:Interval){
    if(!this.managedAccount)throw unavailable()
    return this.accountBusy(this.managedAccount,calendar,range)
  }

  private async accountBusy(account:string,calendar:string,range:Interval){
    return this.query(await this.accountAccess(account,scope),calendar,range)
  }

  private async accountAccess(account:string,permission:string){
    const key=account+':'+permission
    let cached=this.sharedTokens.get(key)
    if(!cached || cached.expires<=Date.now()){
      const metadata=await this.json('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',{
        headers:{'Metadata-Flavor':'Google'},
      })
      const runtime=z.object({access_token:z.string().min(1)}).safeParse(metadata)
      if(!runtime.success)throw unavailable()
      const credentials='https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/'
      const data=await this.json(credentials+encodeURIComponent(account)+':generateAccessToken',{
        method:'POST',headers:{Authorization:'Bearer '+runtime.data.access_token,'Content-Type':'application/json'},
        body:JSON.stringify({scope:[permission],lifetime:'900s'}),
      })
      const token=z.object({accessToken:z.string().min(1),expireTime:timestamp}).safeParse(data)
      if(!token.success)throw unavailable()
      const expires=Date.parse(token.data.expireTime)-60000
      if(expires<=Date.now())throw unavailable()
      cached={access:token.data.accessToken,expires}
      this.sharedTokens.set(key,cached)
    }
    return cached.access
  }

  async managedWriterGranted(calendar:string){
    if(!this.managedAccount)throw unavailable()
    const access=await this.accountAccess(this.managedAccount,aclScope)
    const url='https://www.googleapis.com/calendar/v3/calendars/'+encodeURIComponent(calendar)+'/acl/'+encodeURIComponent('user:'+this.managedAccount)
    const result=z.object({role:z.string(),scope:z.object({type:z.string(),value:z.string()})}).parse(await this.json(url,{headers:{Authorization:'Bearer '+access}}))
    return ['writer','owner'].includes(result.role)&&result.scope.type==='user'&&result.scope.value.toLowerCase()===this.managedAccount.toLowerCase()
  }

  async managedUpdateEvent(calendar:string,id:string,range:Interval|null,summary?:string){
    if(!this.managedAccount)throw unavailable()
    return this.writeEvent(await this.accountAccess(this.managedAccount,writeScope),calendar,id,range,summary)
  }

  authorization(store:string,raw:string,verifier:string,write=false,discover=false,primaryId?:string){
    if(!this.configured || !this.settings)throw unavailable()
    if(write&&!discover&&!this.userOAuthWriteAllowed)throw new Fault(409,'GOOGLE_SHARED_WRITE_REQUIRED','予定の登録は店舗専用カレンダーの共有設定から有効にしてください。')
    const challenge=createHash('sha256').update(verifier).digest('base64url')
    const url=new URL('https://accounts.google.com/o/oauth2/v2/auth')
    url.search=new URLSearchParams({client_id:this.settings.clientId,redirect_uri:this.redirect,response_type:'code',
      scope:primaryId?listScope+' '+scope:discover?listScope:write?scope+' '+writeScope:scope,access_type:discover?'online':'offline',
      prompt:discover?'select_account consent':'consent',state:store+'.'+raw,...(primaryId?{login_hint:primaryId}:{}),
      code_challenge_method:'S256',code_challenge:challenge}).toString()
    return url.href
  }

  delegatedAuthorization(raw:string,verifier:string){
    if(!this.configured||!this.settings)throw unavailable()
    const url=new URL('https://accounts.google.com/o/oauth2/v2/auth')
    url.search=new URLSearchParams({client_id:this.settings.clientId,redirect_uri:this.redirect,response_type:'code',
      scope:listScope+' '+scope,access_type:'offline',prompt:'select_account consent',state:'request.'+raw,
      code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')}).toString()
    return url.href
  }

  async exchangeDelegated(code:string,verifier:string,expected:string){
    const tokens=await this.tokens({code,code_verifier:verifier,grant_type:'authorization_code',redirect_uri:this.redirect})
    const granted=tokens.scope?.split(' ')
    if(!tokens.refresh_token||(granted&&(!granted.includes(scope)||!granted.includes(listScope))))
      throw new Fault(422,'GOOGLE_PERMISSION','Googleでカレンダー一覧と空き時間の参照を許可してください。')
    const url='https://www.googleapis.com/calendar/v3/users/me/calendarList/primary?fields=id,primary,accessRole'
    const primary=z.object({id:managedCalendarID,primary:z.literal(true),accessRole:z.literal('owner')}).safeParse(await this.json(url,{headers:{Authorization:'Bearer '+tokens.access_token}}))
    if(!primary.success||primary.data.id!==expected)
      throw new Fault(422,'GOOGLE_ACCOUNT_MISMATCH','指定されたGoogleアカウントではありません。元の依頼リンクから正しいアカウントを選んでください。')
    const calendars=(await this.listCalendars(tokens.access_token)).filter(c=>c.can_share)
    if(!calendars.length||!calendars.some(c=>c.primary&&c.id===expected))throw unavailable()
    return {refresh:tokens.refresh_token,calendars}
  }

  private async json(url:string,options:RequestInit){
    try{
      const response=await this.request(url,{...options,redirect:'error',signal:AbortSignal.timeout(3200)})
      if(!response.ok)throw unavailable()
      return await response.json() as unknown
    }catch{throw unavailable()}
  }

  private async tokens(data:Record<string,string>){
    if(!this.settings)throw unavailable()
    const payload=await this.json('https://oauth2.googleapis.com/token',{method:'POST',
      body:new URLSearchParams({...data,client_id:this.settings.clientId,client_secret:this.settings.secret})})
    const parsed=z.object({access_token:z.string().min(1),refresh_token:z.string().optional(),
      expires_in:z.number().int().positive(),scope:z.string().optional()}).safeParse(payload)
    if(!parsed.success)throw unavailable()
    return parsed.data
  }

  async exchange(code:string,verifier:string,calendar:string,write=false){
    const tokens=await this.tokens({code,code_verifier:verifier,grant_type:'authorization_code',redirect_uri:this.redirect})
    if(!tokens.refresh_token || (tokens.scope && !tokens.scope.split(' ').includes(scope))) {
      throw new Fault(422,'GOOGLE_PERMISSION','継続的に空き状況を参照する権限をGoogleで許可してください。')
    }
    if(write&&!tokens.scope?.split(' ').includes(writeScope)){
      throw new Fault(422,'GOOGLE_PERMISSION','面談予定の登録・変更を行う権限をGoogleで許可してください。')
    }
    const now=Date.now()
    await this.query(tokens.access_token,calendar,{starts_at:new Date(now),ends_at:new Date(now+day)})
    return tokens.refresh_token
  }

  async exchangePrimary(code:string,verifier:string,expected:string){
    const tokens=await this.tokens({code,code_verifier:verifier,grant_type:'authorization_code',redirect_uri:this.redirect})
    const granted=tokens.scope?.split(' ')
    if(!tokens.refresh_token||(granted&&(!granted.includes(scope)||!granted.includes(listScope))))
      throw new Fault(422,'GOOGLE_PERMISSION','Googleでカレンダー一覧と空き時間の参照を許可してください。')
    const url='https://www.googleapis.com/calendar/v3/users/me/calendarList/primary?fields=id,primary,accessRole'
    const data=await this.json(url,{headers:{Authorization:'Bearer '+tokens.access_token}})
    const primary=z.object({id:managedCalendarID,primary:z.literal(true).optional(),accessRole:z.literal('owner')}).safeParse(data)
    if(!primary.success||primary.data.id!==expected)
      throw new Fault(422,'GOOGLE_PRIMARY_ACCOUNT','最初に選んだGoogleアカウントで空き時間の参照を許可してください。')
    const now=Date.now()
    await this.query(tokens.access_token,expected,{starts_at:new Date(now),ends_at:new Date(now+day)})
    return tokens.refresh_token
  }

  async discoverCalendars(code:string,verifier:string){
    // Online, read-only metadata lookup. Do not store OAuth credentials or
    // request access to event details, write access or calendar permissions.
    const tokens=await this.tokens({code,code_verifier:verifier,grant_type:'authorization_code',redirect_uri:this.redirect})
    if(tokens.scope&&!tokens.scope.split(' ').includes(listScope))throw new Fault(422,'GOOGLE_PERMISSION','Googleでカレンダー一覧の表示を許可してください。')
    return this.listCalendars(tokens.access_token)
  }

  private async listCalendars(access:string){
    const calendars=new Map<string,CalendarChoice>()
    let pageToken:string|undefined
    for(let page=0;page<8;page++){
      const url=new URL('https://www.googleapis.com/calendar/v3/users/me/calendarList')
      url.searchParams.set('maxResults','250')
      url.searchParams.set('showHidden','true')
      url.searchParams.set('fields','nextPageToken,items(id,summary,summaryOverride,primary,accessRole)')
      if(pageToken)url.searchParams.set('pageToken',pageToken)
      const data=await this.json(url.href,{headers:{Authorization:'Bearer '+access}})
      const parsed=z.object({nextPageToken:z.string().optional(),items:z.array(z.object({
        id:z.string(),summary:z.string().optional(),summaryOverride:z.string().optional(),primary:z.boolean().optional(),accessRole:z.string()
      })).optional()}).safeParse(data)
      if(!parsed.success)throw unavailable()
      for(const item of parsed.data.items??[]){
        const candidate=managedCalendarID.safeParse(item.id)
        if(!candidate.success||!['owner','writer','writerWithoutPrivateAccess','reader','freeBusyReader'].includes(item.accessRole))continue
        const id=candidate.data
        // An email-style ID is only offered when Google identifies it as the
        // selected user's primary calendar. Other users' personal calendars
        // are not selectable simply because they appear in the list.
        if(!groupCalendarID.test(id)&&!(item.primary&&item.accessRole==='owner'))continue
        const primary=item.primary===true&&item.accessRole==='owner'
        calendars.set(id,{id,name:(item.summaryOverride||item.summary||'名称未設定').slice(0,160),can_share:item.accessRole==='owner',...(primary?{primary:true as const}:{})})
      }
      pageToken=parsed.data.nextPageToken
      if(!pageToken)return [...calendars.values()].sort((a,b)=>Number(!!b.primary)-Number(!!a.primary)||a.name.localeCompare(b.name,'ja'))
    }
    throw new Fault(422,'GOOGLE_CALENDAR_LIST','カレンダー数が多いため一覧を取得できません。設定ページのURLを貼り付ける方法をご利用ください。')
  }

  private async query(access:string,id:string,range:Interval){
    const data=await this.json('https://www.googleapis.com/calendar/v3/freeBusy',{method:'POST',
      headers:{Authorization:'Bearer '+access,'Content-Type':'application/json'},
      body:JSON.stringify({timeMin:range.starts_at.toISOString(),timeMax:range.ends_at.toISOString(),
        items:[{id}],calendarExpansionMax:1,groupExpansionMax:1}),
    })
    const result=z.object({calendars:z.record(z.string(),z.object({errors:z.array(z.unknown()).optional(),
      busy:z.array(z.object({start:timestamp,end:timestamp})).optional()}))}).safeParse(data)
    if(!result.success)throw unavailable()
    const all=Object.values(result.data.calendars)
    const calendar=Object.hasOwn(result.data.calendars,id)?result.data.calendars[id]:
      id==='primary'&&all.length===1?all[0]:null
    if(!calendar?.busy || calendar.errors?.length)throw unavailable()
    const periods=calendar.busy.map(p=>({starts_at:new Date(p.start),ends_at:new Date(p.end)}))
    if(periods.some(p=>p.ends_at<=p.starts_at))throw unavailable()
    return periods
  }

  private async access(credential:CalendarCredential){
    if(!this.configured)throw unavailable()
    const key=credential.refresh_box
    let cached=this.recent.get(key)
    if(!cached||cached.expires<=Date.now()){
      let refresh:string
      try{refresh=unseal(this.cfg,boxContext(credential.tenant_id,credential.store_id),key)}
      catch{throw unavailable()}
      const tokens=await this.tokens({refresh_token:refresh,grant_type:'refresh_token'})
      cached={access:tokens.access_token,expires:Date.now()+(tokens.expires_in-60)*1000}
      if(this.recent.size>=100)this.recent.clear()
      this.recent.set(key,cached)
    }
    return cached.access
  }

  async busy(credential:CalendarCredential,range:Interval,calendar=credential.calendar_id) {
    if(credential.oauth_events){
      if(!this.eventsOAuth||credential.reconnect_required_at)throw new Fault(409,'GOOGLE_RECONNECT_REQUIRED','Googleカレンダーの再連携が必要です。')
      if(calendar!==credential.calendar_id&&calendar!=='primary')throw new Fault(422,'GOOGLE_CALENDAR_MISMATCH','この連携で照合できるのはメインカレンダーのみです。')
      return this.eventsOAuth.busy({...credential,linked_by:credential.linked_by??null},range.starts_at,range.ends_at)
    }
    return this.query(await this.access(credential),calendar,range)
  }

  async updateEvent(credential:CalendarCredential,calendar:string,id:string,range:Interval|null,summary?:string){
    if(!credential.write_granted)throw unavailable()
    if(credential.oauth_events){
      if(!this.eventsOAuth||credential.reconnect_required_at)throw new Fault(409,'GOOGLE_RECONNECT_REQUIRED','Googleカレンダーの再連携が必要です。')
      if(calendar!==credential.calendar_id&&calendar!=='primary')throw new Fault(422,'GOOGLE_CALENDAR_MISMATCH','この連携で編集できるのはメインカレンダーのみです。')
      return this.eventsOAuth.upsert({...credential,linked_by:credential.linked_by??null},id,range,summary)
    }
    return this.writeEvent(await this.access(credential),calendar,id,range,summary)
  }

  private async writeEvent(access:string,calendar:string,id:string,range:Interval|null,summary='Night PRO LINE 面談'){
    const root='https://www.googleapis.com/calendar/v3/calendars/'+encodeURIComponent(calendar)+'/events'
    const event=root+'/'+encodeURIComponent(id)
    const headers={Authorization:'Bearer '+access,'Content-Type':'application/json'}
    const call=(url:string,method:string,body?:object)=>this.request(url+'?sendUpdates=none',{
      method,headers,body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(3200),
    })
    try{
      if(!range){
        const response=await call(event,'DELETE')
        if(response.ok||[404,410].includes(response.status))return
        throw unavailable()
      }
      const data={summary,visibility:'private',
        start:{dateTime:range.starts_at.toISOString()},end:{dateTime:range.ends_at.toISOString()}}
      const updated=await call(event,'PATCH',data)
      if(updated.ok)return
      if(updated.status!==404&&updated.status!==410)throw unavailable()
      const inserted=await call(root,'POST',{id,...data})
      if(inserted.ok)return
      if(inserted.status===409&&(await call(event,'PATCH',data)).ok)return
      throw unavailable()
    }catch{throw unavailable()}
  }
}

export function googleFromEnvironment(cfg:Config){
  const clientId=process.env.GOOGLE_CALENDAR_CLIENT_ID,secret=process.env.GOOGLE_CALENDAR_CLIENT_SECRET
  const store=process.env.GOOGLE_SHARED_CALENDAR_STORE,calendar=process.env.GOOGLE_SHARED_CALENDAR_ID
  const account=process.env.GOOGLE_SHARED_CALENDAR_ACCOUNT
  const extra=process.env.GOOGLE_SHARED_CALENDARS
  const shared=extra?z.array(sharedCalendarSettings).max(100).parse(JSON.parse(extra)):[]
  if(store||calendar||account)shared.push(sharedCalendarSettings.parse({store,calendar,account}))
  const managed=process.env.GOOGLE_STORE_CALENDAR_ACCOUNT?serviceAccount.parse(process.env.GOOGLE_STORE_CALENDAR_ACCOUNT):undefined
  // In managed production, personal OAuth only needs non-sensitive scopes.
  // Event writes use explicit calendar sharing; legacy OAuth tokens remain readable.
  return new InterviewGoogle(cfg,clientId&&secret?{clientId,secret}:undefined,fetch,shared,managed,!managed,googleEventsFromEnvironment(cfg,clientId,secret))
}
export async function beginCalendarLink(db:DB,actor:Actor,store:string,calendar:string,google:InterviewGoogle,discover=false){
  const state=token(),verifier=token()
  await lockDispatch(db,actor.tenant_id)
  await requireFeature(db,store,'google_calendar_enabled')
  if(discover&&(actor.role!=='admin'||!google.canManageLink(store)))throw forbidden()
  if(!discover&&(await calendarRecord(db,store))?.oauth_events)throw new Fault(409,'GOOGLE_EVENTS_ACTIVE','現在はGoogle OAuth連携を使用中です。変更は新方式から行ってください。')
  const write=!discover&&(await storeFeatures(db,store)).google_write_enabled
  const shared=await sharedCalendarFor(db,google,store)
  if(!discover&&shared&&(!write||calendar!==shared.calendar_id))throw new Fault(409,'GOOGLE_SHARED_CALENDAR','共有カレンダーは空き時間を照合済みです。予定の書き込み連携には同じIDを指定してください。')
  const url=google.authorization(store,state,verifier,write,discover)
  await db.query(`INSERT INTO interview_google_session
    (store_id,tenant_id,actor_id,state_hash,calendar_id,verifier,expires_at,write_requested)
    VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '10 minutes',$7)
    ON CONFLICT (store_id) DO UPDATE SET actor_id=excluded.actor_id,state_hash=excluded.state_hash,
      calendar_id=excluded.calendar_id,verifier=excluded.verifier,used=false,expires_at=excluded.expires_at,
      write_requested=excluded.write_requested,primary_requested=false`,
    [store,actor.tenant_id,actor.id,digest(state),discover?calendarDiscoveryMarker:calendar,verifier,write])
  return {url}
}

export async function finishCalendarDiscovery(db:DB,cfg:Config,actor:Actor,store:string,state:string,google:InterviewGoogle,calendars:CalendarChoice[]){
  await lockDispatch(db,actor.tenant_id)
  await requireFeature(db,store,'google_calendar_enabled')
  if(actor.role!=='admin'||!google.canManageLink(store))throw forbidden()
  const removed=await db.query(`DELETE FROM interview_google_session
    WHERE store_id=$1 AND actor_id=$2 AND state_hash=$3 AND used AND NOT primary_requested AND calendar_id=$4 AND expires_at>clock_timestamp()`,
    [store,actor.id,digest(state),calendarDiscoveryMarker])
  if(!removed.rowCount)throw invalidState()
  const shared=await sharedCalendarFor(db,google,store)
  const record=await calendarRecord(db,store)
  const {rows:[location]}=await db.query<{name:string}>('SELECT name FROM store WHERE id=$1',[store])
  if(!location)throw missing()
  return {calendars:calendars.map(c=>c.primary?{...c,primary_selection:primarySelection(cfg,actor,store,c.id)}:c),account:google.managedAccount!,connected_calendar_id:shared?.calendar_id??record?.calendar_id??null,store_name:location.name}
}

export async function claimCalendarLink(db:DB,actor:Actor,store:string,state:string){
  await requireFeature(db,store,'google_calendar_enabled')
  const {rows:[pending]}=await db.query<{calendar_id:string;verifier:string;write_requested:boolean;primary_requested:boolean}>(`UPDATE interview_google_session SET used=true
    WHERE store_id=$1 AND actor_id=$2 AND state_hash=$3 AND NOT used AND expires_at>clock_timestamp()
    RETURNING calendar_id,verifier,write_requested,primary_requested`,[store,actor.id,digest(state)])
  if(!pending)throw invalidState()
  if((pending.calendar_id===calendarDiscoveryMarker||pending.calendar_id===oauthEventsMarker||pending.primary_requested)&&actor.role!=='admin')throw forbidden()
  return pending
}

export async function finishCalendarLink(db:DB,cfg:Config,actor:Actor,store:string,state:string,refresh:string){
  await lockDispatch(db,actor.tenant_id)
  await requireFeature(db,store,'google_calendar_enabled')
  const {rows:[pending]}=await db.query<{calendar_id:string;write_requested:boolean}>(`DELETE FROM interview_google_session
    WHERE store_id=$1 AND actor_id=$2 AND state_hash=$3 AND used AND NOT primary_requested AND expires_at>clock_timestamp()
    RETURNING calendar_id,write_requested`,[store,actor.id,digest(state)])
  if(!pending||[calendarDiscoveryMarker,oauthEventsMarker].includes(pending.calendar_id)||(await calendarRecord(db,store))?.oauth_events)throw invalidState()
  await db.query(`INSERT INTO interview_google_calendar (store_id,tenant_id,calendar_id,refresh_box,write_granted)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT (store_id) DO UPDATE SET calendar_id=excluded.calendar_id,
      refresh_box=excluded.refresh_box,write_granted=excluded.write_granted`,
    [store,actor.tenant_id,pending.calendar_id,seal(cfg,boxContext(actor.tenant_id,store),refresh),pending.write_requested])
  await db.query('UPDATE store SET google_events_disconnected=false WHERE id=$1 AND google_events_disconnected',[store])
  await audit(db,actor.tenant_id,store,actor.id,'interview.google.link',store)
}

export async function unlinkInterviewCalendar(db:DB,actor:Actor,store:string,google?:InterviewGoogle){
  await lockDispatch(db,actor.tenant_id)
  const credential=await calendarRecord(db,store)
  const managed=await managedCalendarRecord(db,store)
  if(credential?.oauth_events){
    if(actor.role!=='admin')throw forbidden()
    if(!google?.eventsOAuth)throw unavailable()
    // Revocation stops future writes; never delete existing Google events or
    // bookings as part of disconnect. The next link checks future sync IDs.
    await google.eventsOAuth.revoke({...credential,linked_by:credential.linked_by??null})
    await db.query('DELETE FROM interview_shared_calendar WHERE store_id=$1',[store])
    await db.query('UPDATE store SET google_events_disconnected=true WHERE id=$1',[store])
  }else if(managed?.freebusy_via_oauth){
    if(actor.role!=='admin')throw forbidden()
    if(managed.write_granted)await assertNoFutureSyncedEvents(db,store,managed.calendar_id)
    await db.query('DELETE FROM interview_shared_calendar WHERE store_id=$1',[store])
  }
  await db.query('DELETE FROM interview_google_session WHERE store_id=$1',[store])
  await db.query('DELETE FROM interview_google_calendar WHERE store_id=$1',[store])
  await audit(db,actor.tenant_id,store,actor.id,'interview.google.unlink',store)
  return {connected:false}
}

export async function calendarRecord(db:DB,store:string){
  return (await db.query<CalendarCredential>('SELECT * FROM interview_google_calendar WHERE store_id=$1',[store])).rows[0]
}

export async function managedCalendarRecord(db:DB,store:string){
  return (await db.query<{calendar_id:string;linked_at:Date;write_granted:boolean;freebusy_via_oauth:boolean}>(
    'SELECT calendar_id,linked_at,write_granted,freebusy_via_oauth FROM interview_shared_calendar WHERE store_id=$1',[store])).rows[0]
}
async function sharedCalendarFor(db:DB,google:InterviewGoogle,store:string){
  const record=await managedCalendarRecord(db,store)
  if(record)return {calendar_id:record.calendar_id,managed:true,write_granted:record.write_granted,freebusy_via_oauth:record.freebusy_via_oauth}
  const legacy=google.sharedCalendar(store)
  if(legacy&&(await db.query<{google_events_disconnected:boolean}>('SELECT google_events_disconnected FROM store WHERE id=$1',[store])).rows[0]?.google_events_disconnected)return null
  return legacy?{calendar_id:legacy,managed:false,write_granted:false,freebusy_via_oauth:false}:null
}

const sharedConflict=()=>new Fault(409,'GOOGLE_SHARED_CALENDAR','別の連携が設定済みです。別店舗で使用していないカレンダーを選択してください。')
async function checkManagedSwitch(db:DB,store:string,calendar:string,google:InterviewGoogle){
  const legacyOwner=google.legacyCalendarOwner(calendar)
  if(!google.canManageLink(store)||(legacyOwner&&legacyOwner!==store))throw sharedConflict()
  const previous=await managedCalendarRecord(db,store)
  if(previous?.write_granted&&previous.calendar_id!==calendar)await assertNoFutureSyncedEvents(db,store,previous.calendar_id)
  const credential=await calendarRecord(db,store)
  if(credential&&credential.calendar_id!==calendar&&(!previous?.freebusy_via_oauth||credential.calendar_id!==previous.calendar_id))throw sharedConflict()
  return {previous,credential}
}
async function assertNoFutureSyncedEvents(db:DB,store:string,calendar:string){
  const active=await db.query(`SELECT 1 FROM interview_google_sync g JOIN interview_booking b ON b.id=g.booking_id JOIN interview_slot s ON s.id=b.slot_id
      WHERE g.store_id=$1 AND s.ends_at>now() AND $2=ANY(g.calendars) LIMIT 1`,[store,calendar])
  if(active.rowCount)throw new Fault(409,'GOOGLE_SHARED_CALENDAR','以前のカレンダーに今後の面談予定が登録されています。面談終了後に連携先を変更してください。')
}
async function saveManagedCalendar(db:DB,actor:Actor,store:string,calendar:string,direct:boolean){
  await db.query('UPDATE store SET google_events_disconnected=false WHERE id=$1 AND google_events_disconnected',[store])
  try{
    await db.query(`INSERT INTO interview_shared_calendar(store_id,tenant_id,calendar_id,linked_by,freebusy_via_oauth)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT (store_id) DO UPDATE SET calendar_id=excluded.calendar_id,
      write_granted=CASE WHEN interview_shared_calendar.calendar_id=excluded.calendar_id THEN interview_shared_calendar.write_granted ELSE false END,
      linked_by=excluded.linked_by,linked_at=clock_timestamp(),freebusy_via_oauth=excluded.freebusy_via_oauth`,[store,actor.tenant_id,calendar,actor.id,direct])
  }catch(error){if((error as {code?:string}).code==='23505')throw sharedConflict();throw error}
}
// External recipients have only a scoped, expiring capability, not a staff
// session. The caller verifies the request issuer, account, and selected
// calendar before invoking this same transactional connection logic.
// The new SDK mode only accesses the explicitly owned primary calendar. It
// retains the old methods for stores which have not migrated.
export async function beginEventsCalendarLink(db:DB,actor:Actor,store:string,google:InterviewGoogle){
  if(actor.role!=='admin')throw forbidden()
  await lockDispatch(db,actor.tenant_id)
  await requireFeature(db,store,'google_calendar_enabled')
  if(!google.eventsOAuth?.allows(store))throw new Fault(409,'GOOGLE_EVENTS_DISABLED','Googleの予定編集認可方式はこの店舗では有効になっていません。')
  const state=token(),verifier=token()
  const url=google.eventsOAuth.authorization(store+'.'+state,verifier)
  await db.query(`INSERT INTO interview_google_session(store_id,tenant_id,actor_id,state_hash,calendar_id,verifier,expires_at,write_requested,primary_requested)
    VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '10 minutes',true,false)
    ON CONFLICT(store_id) DO UPDATE SET actor_id=excluded.actor_id,state_hash=excluded.state_hash,calendar_id=excluded.calendar_id,
      verifier=excluded.verifier,used=false,expires_at=excluded.expires_at,write_requested=true,primary_requested=false`,
    [store,actor.tenant_id,actor.id,digest(state),oauthEventsMarker,verifier])
  return {url}
}
export async function linkEventsCalendar(db:DB,actor:Actor,store:string,calendar:string,refresh:string,google:InterviewGoogle){
  if(actor.role!=='admin')throw forbidden()
  await lockDispatch(db,actor.tenant_id)
  await requireFeature(db,store,'google_calendar_enabled')
  if(!google.eventsOAuth?.allows(store))throw new Fault(409,'GOOGLE_EVENTS_DISABLED','この店舗では予定編集の認可方式が有効ではありません。')
  const canonical=managedCalendarID.parse(calendar)
  const legacyOwner=google.legacyCalendarOwner(canonical)
  if(legacyOwner&&legacyOwner!==store)throw sharedConflict()
  // Never transfer a scheduled appointment from somebody else's calendar.
  // The old sync's canonical IDs remain the source of truth even on unlink.
  const other=await db.query(`SELECT 1 FROM interview_google_sync g JOIN interview_booking b ON b.id=g.booking_id
    JOIN interview_slot s ON s.id=b.slot_id WHERE g.store_id=$1 AND s.ends_at>now()
    AND EXISTS(SELECT 1 FROM unnest(g.calendars) AS old(id) WHERE old.id<>$2) LIMIT 1`,[store,canonical])
  if(other.rowCount)throw new Fault(409,'GOOGLE_SHARED_CALENDAR','別のカレンダーに今後の面談予定が残っています。予定終了後に変更してください。')
  const features=await storeFeatures(db,store)
  if(features.interviewers_enabled&&(await db.query("SELECT 1 FROM interview_host WHERE store_id=$1 AND active AND calendar_id IS NOT NULL AND calendar_id NOT IN ($2,'primary')",[store,canonical])).rowCount)
    throw new Fault(409,'GOOGLE_CALENDAR_MISMATCH','担当者別カレンダーを使っている店舗はメインカレンダーのみの連携に変更できません。')
  const credential=google.eventsOAuth.protectedCredential({tenant_id:actor.tenant_id,store_id:store,calendar_id:canonical,linked_by:actor.id},refresh)
  const now=new Date()
  await google.eventsOAuth.busy(credential,now,new Date(+now+day))
  // This table has a unique canonical calendar_id across all stores/tenants.
  await saveManagedCalendar(db,actor,store,canonical,true)
  await db.query('UPDATE interview_shared_calendar SET write_granted=false WHERE store_id=$1',[store])
  await db.query(`INSERT INTO interview_google_calendar(store_id,tenant_id,calendar_id,refresh_box,write_granted,oauth_events,linked_by)
    VALUES($1,$2,$3,$4,true,true,$5) ON CONFLICT(store_id) DO UPDATE SET calendar_id=excluded.calendar_id,
    refresh_box=excluded.refresh_box,write_granted=true,oauth_events=true,linked_by=excluded.linked_by,reconnect_required_at=NULL`,
    [store,actor.tenant_id,canonical,credential.refresh_box,actor.id])
  await db.query('UPDATE store SET google_write_enabled=true,revision=revision+1 WHERE id=$1 AND NOT google_write_enabled',[store])
  await db.query('DELETE FROM interview_google_session WHERE store_id=$1',[store])
  await audit(db,actor.tenant_id,store,actor.id,'interview.google.events.link',store)
  return {connected:true,write_granted:true,oauth_events:true}
}
export async function finishEventsCalendarLink(db:DB,actor:Actor,store:string,state:string,calendar:string,refresh:string,google:InterviewGoogle){
  await lockDispatch(db,actor.tenant_id)
  const pending=await db.query(`SELECT 1 FROM interview_google_session WHERE store_id=$1 AND actor_id=$2 AND state_hash=$3
    AND used AND calendar_id=$4 AND expires_at>clock_timestamp() FOR UPDATE`,[store,actor.id,digest(state),oauthEventsMarker])
  if(!pending.rowCount)throw invalidState()
  return linkEventsCalendar(db,actor,store,calendar,refresh,google)
}
export async function linkDelegatedCalendar(db:DB,cfg:Config,actor:Actor,store:string,calendar:string,refresh:string,google:InterviewGoogle,wantWrite:boolean){
  if(actor.role!=='admin')throw forbidden()
  await lockDispatch(db,actor.tenant_id)
  await requireFeature(db,store,'google_calendar_enabled')
  const {previous,credential}=await checkManagedSwitch(db,store,calendar,google)
  if(credential?.write_granted)throw new Fault(409,'GOOGLE_SHARED_CALENDAR','現在の予定書き込み連携はこの依頼から変更できません。管理会社にご確認ください。')
  // Verify the new credentials and preserve previous write access if the same
  // calendar was already in use. No database change until checks pass.
  const sealed:CalendarCredential={calendar_id:calendar,refresh_box:seal(cfg,boxContext(actor.tenant_id,store),refresh),tenant_id:actor.tenant_id,store_id:store,write_granted:false}
  const now=Date.now()
  await google.busy(sealed,{starts_at:new Date(now),ends_at:new Date(now+day)})
  const needsWrite=wantWrite||!!(previous?.calendar_id===calendar&&previous.write_granted)
  if(needsWrite){
    try{if(!await google.managedWriterGranted(calendar))throw unavailable()}
    catch{throw new Fault(422,'GOOGLE_SHARED_WRITE_PERMISSION','Googleで指定された共有先に予定の変更権限を設定してから、もう一度連携してください。')}
  }
  await saveManagedCalendar(db,actor,store,calendar,true)
  await db.query(`INSERT INTO interview_google_calendar(store_id,tenant_id,calendar_id,refresh_box,write_granted)
    VALUES($1,$2,$3,$4,false) ON CONFLICT (store_id) DO UPDATE SET calendar_id=excluded.calendar_id,
      refresh_box=excluded.refresh_box,write_granted=false`,[store,actor.tenant_id,calendar,sealed.refresh_box])
  if(needsWrite)await enableManagedCalendarWrite(db,actor,store,google)
  await db.query('DELETE FROM interview_google_session WHERE store_id=$1',[store])
  await audit(db,actor.tenant_id,store,actor.id,'interview.google.delegated.link',store)
  return {connected:true,write_granted:needsWrite}
}

export async function beginPrimaryCalendarLink(db:DB,cfg:Config,actor:Actor,store:string,calendar:string,google:InterviewGoogle,proof?:string){
  if(actor.role!=='admin')throw forbidden()
  await lockDispatch(db,actor.tenant_id)
  await requireFeature(db,store,'google_calendar_enabled')
  verifyPrimarySelection(cfg,actor,store,calendar,proof)
  const {credential}=await checkManagedSwitch(db,store,calendar,google)
  if(credential?.write_granted)throw new Fault(409,'GOOGLE_SHARED_CALENDAR','従来の予定書き込み連携が有効です。現在の連携を維持してください。')
  const state=token(),verifier=token(),url=google.authorization(store,state,verifier,false,false,calendar)
  await db.query(`INSERT INTO interview_google_session(store_id,tenant_id,actor_id,state_hash,calendar_id,verifier,expires_at,write_requested,primary_requested)
    VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '10 minutes',false,true)
    ON CONFLICT (store_id) DO UPDATE SET actor_id=excluded.actor_id,state_hash=excluded.state_hash,calendar_id=excluded.calendar_id,
    verifier=excluded.verifier,used=false,expires_at=excluded.expires_at,write_requested=false,primary_requested=true`,
    [store,actor.tenant_id,actor.id,digest(state),calendar,verifier])
  return {url}
}
export async function finishPrimaryCalendarLink(db:DB,cfg:Config,actor:Actor,store:string,state:string,refresh:string,google:InterviewGoogle){
  if(actor.role!=='admin')throw forbidden()
  await lockDispatch(db,actor.tenant_id)
  await requireFeature(db,store,'google_calendar_enabled')
  const {rows:[pending]}=await db.query<{calendar_id:string}>(`DELETE FROM interview_google_session
    WHERE store_id=$1 AND actor_id=$2 AND state_hash=$3 AND used AND primary_requested AND expires_at>clock_timestamp()
    RETURNING calendar_id`,[store,actor.id,digest(state)])
  if(!pending)throw invalidState()
  const {credential}=await checkManagedSwitch(db,store,pending.calendar_id,google)
  if(credential?.write_granted)throw sharedConflict()
  await saveManagedCalendar(db,actor,store,pending.calendar_id,true)
  await db.query(`INSERT INTO interview_google_calendar(store_id,tenant_id,calendar_id,refresh_box,write_granted)
    VALUES($1,$2,$3,$4,false) ON CONFLICT (store_id) DO UPDATE SET calendar_id=excluded.calendar_id,refresh_box=excluded.refresh_box,write_granted=false`,
    [store,actor.tenant_id,pending.calendar_id,seal(cfg,boxContext(actor.tenant_id,store),refresh)])
  await audit(db,actor.tenant_id,store,actor.id,'interview.google.primary.link',store)
  return {connected:true,primary_oauth:true}
}

export async function linkManagedCalendar(db:DB,cfg:Config,actor:Actor,store:string,calendar:string,google:InterviewGoogle,proof?:string){
  if(actor.role!=='admin')throw forbidden()
  await lockDispatch(db,actor.tenant_id)
  await requireFeature(db,store,'google_calendar_enabled')
  if((await calendarRecord(db,store))?.oauth_events)throw new Fault(409,'GOOGLE_EVENTS_ACTIVE','現在はGoogle OAuth連携を使用中です。変更は新方式から行ってください。')
  if(!groupCalendarID.test(calendar)&&(await managedCalendarRecord(db,store))?.calendar_id!==calendar)verifyPrimarySelection(cfg,actor,store,calendar,proof)
  const {previous,credential}=await checkManagedSwitch(db,store,calendar,google)
  // A previously linked primary does not need external sharing to check its own availability.
  if(previous?.freebusy_via_oauth&&previous.calendar_id===calendar){
    if(!credential||credential.calendar_id!==calendar)throw unavailable()
    const now=Date.now()
    await google.busy(credential,{starts_at:new Date(now),ends_at:new Date(now+day)})
    return {connected:true}
  }
  await saveManagedCalendar(db,actor,store,calendar,false)
  const now=Date.now()
  try{await google.managedBusy(calendar,{starts_at:new Date(now),ends_at:new Date(now+day)})}
  catch{throw new Fault(422,'GOOGLE_SHARED_PERMISSION','Googleカレンダーを確認できません。カレンダーIDと共有権限（時間枠のみ）を確認してください。')}
  if(previous?.freebusy_via_oauth&&credential?.calendar_id===previous.calendar_id)await db.query('DELETE FROM interview_google_calendar WHERE store_id=$1',[store])
  await db.query('DELETE FROM interview_google_session WHERE store_id=$1',[store])
  await audit(db,actor.tenant_id,store,actor.id,'interview.google.shared.link',store)
  return {connected:true}
}

export async function enableManagedCalendarWrite(db:DB,actor:Actor,store:string,google:InterviewGoogle){
  if(actor.role!=='admin')throw forbidden()
  await lockDispatch(db,actor.tenant_id)
  await requireFeature(db,store,'google_calendar_enabled')
  const current=await managedCalendarRecord(db,store)
  if((await calendarRecord(db,store))?.oauth_events)throw new Fault(409,'GOOGLE_EVENTS_ACTIVE','Google OAuth連携で予定登録は有効です。共有設定は不要です。')
  if(!current||!google.canManageLink(store))throw new Fault(409,'GOOGLE_SHARED_CALENDAR','先にこの店舗のGoogleカレンダーを連携してください。')
  const rejected=()=>new Fault(422,'GOOGLE_SHARED_WRITE_PERMISSION','Googleカレンダーの共有権限を「すべての予定の詳細の変更や表示ができます」（上から4番目）に設定してください。')
  try{if(!await google.managedWriterGranted(current.calendar_id))throw rejected()}catch{throw rejected()}
  await db.query('UPDATE interview_shared_calendar SET write_granted=true WHERE store_id=$1',[store])
  await db.query('UPDATE store SET google_write_enabled=true,revision=revision+1 WHERE id=$1 AND NOT google_write_enabled',[store])
  await audit(db,actor.tenant_id,store,actor.id,'interview.google.shared.write',store)
  return {connected:true,write_granted:true}
}

export async function calendarTitleIncludesName(db:DB,store:string){
  const {rows:[r]}=await db.query<{google_write_include_name:boolean}>('SELECT google_write_include_name FROM store WHERE id=$1',[store])
  return !!r?.google_write_include_name
}
export const calendarTitleInput=z.strictObject({include_name:z.boolean()})
export async function saveCalendarTitle(db:DB,actor:Actor,store:string,includeName:boolean,google:InterviewGoogle){
  if(actor.role!=='admin')throw forbidden()
  await lockDispatch(db,actor.tenant_id)
  await requireFeature(db,store,'google_calendar_enabled')
  await requireFeature(db,store,'google_write_enabled')
  const managed=await managedCalendarRecord(db,store),oauth=await calendarRecord(db,store)
  if(!(managed?.write_granted&&google.canManageLink(store))&&!(oauth?.write_granted&&(oauth.oauth_events?google.eventsOAuth:google.configured)))throw new Fault(409,'GOOGLE_SHARED_WRITE_PERMISSION','先にGoogleカレンダーへの予定登録を有効にしてください。')
  await db.query('UPDATE store SET google_write_include_name=$2,revision=revision+1 WHERE id=$1 AND google_write_include_name<>$2',[store,includeName])
  await audit(db,actor.tenant_id,store,actor.id,'interview.google.title',store,null,{include_name:includeName})
  return {include_name:includeName}
}

export async function googleBusy(db:DB,google:InterviewGoogle,store:string,range:Interval,alternate?:string,required=false){
  const enabled=(await storeFeatures(db,store)).google_calendar_enabled
  if(!enabled){
    if(required)throw unavailable()
    return []
  }
  const shared=await sharedCalendarFor(db,google,store)
  const match=shared&&(!alternate||alternate===shared.calendar_id)
  const record=match&&!shared?.freebusy_via_oauth?null:await calendarRecord(db,store)
  // In a self-service production deployment, enabling Google means a
  // calendar must be connected before any reservation can be accepted.
  // LINE-only stores can explicitly switch off the feature.
  if(!match&&!record&&(alternate||required||!!google.managedAccount||!!google.eventsOAuth?.allows(store)))throw unavailable()
  try{
    if(match&&shared){
      if(shared.freebusy_via_oauth){
        if(!record||record.calendar_id!==shared.calendar_id)throw unavailable()
        return await google.busy(record,range,shared.calendar_id)
      }
      return await (shared.managed?google.managedBusy(shared.calendar_id,range):google.sharedBusy(store,range,shared.calendar_id))
    }
    return record?await google.busy(record,range,alternate):[]
  }catch(error){
    if(record?.oauth_events&&error instanceof Fault&&error.code==='GOOGLE_RECONNECT_REQUIRED'){
      // Persist the observation from successful read transactions so other
      // instances show the same status. Never mark a newly replaced credential.
      await db.query(`UPDATE interview_google_calendar SET reconnect_required_at=clock_timestamp()
        WHERE store_id=$1 AND oauth_events AND refresh_box=$2 AND reconnect_required_at IS NULL`,[store,record.refresh_box])
    }
    console.warn(JSON.stringify({severity:'WARNING',event:'integration_failure',provider:'google',operation:'availability'}))
    throw error
  }
}

export async function availabilityOverview(db:DB,store:string,google:InterviewGoogle,canManage=false){
  const record=await calendarRecord(db,store)
  const shared=await sharedCalendarFor(db,google,store)
  const features=await storeFeatures(db,store)
  const {rows:blocks}=await db.query(`SELECT id,starts_at,ends_at,note FROM interview_block
    WHERE store_id=$1 AND ends_at>now() ORDER BY starts_at LIMIT 200`,[store])
  const reconnect=!!(record?.oauth_events&&(record.reconnect_required_at||!google.eventsOAuth||google.eventsOAuth.needsReconnect({...record,linked_by:record.linked_by??null})))
  const connection=shared?{configured:shared.freebusy_via_oauth?!!(record?.oauth_events?google.eventsOAuth:google.configured):shared.managed?!!google.managedAccount:true,connected:shared.freebusy_via_oauth?record?.calendar_id===shared.calendar_id&&!reconnect:true,calendar_id:shared.calendar_id,shared:true}:
    {configured:google.configured,connected:!!record&&!reconnect,calendar_id:record?.calendar_id??null}
  return {google:connection,events_oauth:!!record?.oauth_events,events_oauth_available:canManage&&!!google.eventsOAuth?.allows(store),google_reconnect_required:reconnect,primary_oauth:!!shared?.freebusy_via_oauth,user_oauth_write_available:google.userOAuthWriteAllowed,
    ...(canManage&&google.canManageLink(store)?{managed_calendar_account:google.managedAccount,calendar_picker_available:google.configured}:{}),
    google_enabled:features.google_calendar_enabled,google_write_enabled:features.google_write_enabled,
    managed_calendar_linked:shared?.managed??false,managed_calendar_write_granted:!!shared?.write_granted,
    google_write_granted:!!(shared?.write_granted||record?.write_granted),google_write_include_name:await calendarTitleIncludesName(db,store),google_title_manage:canManage,blocks}
}

export async function localBlocks(db:DB,store:string,range:Interval){
  return (await db.query<Interval>(`SELECT starts_at,ends_at FROM interview_block
    WHERE store_id=$1 AND starts_at<$3 AND ends_at>$2`,[store,range.starts_at,range.ends_at])).rows
}

export async function addBlock(db:DB,cfg:Config,actor:Actor,store:string,key:string,input:z.infer<typeof blockInput>){
  await lockDispatch(db,actor.tenant_id)
  await requireFeature(db,store,'interviews_enabled')
  return once(db,cfg,actor,'interview.block',key,{store,input},async()=>{
    const start=new Date(input.starts_at),end=new Date(input.ends_at)
    if(+end<=Date.now()||+end<=+start||+end-+start>31*day) {
      throw new Fault(422,'INTERVIEW_BLOCK_TIME','終了は開始より後にし、受付停止期間は31日以内で設定してください。')
    }
    const id=newId()
    await db.query('INSERT INTO interview_block VALUES($1,$2,$3,$4,$5,$6)',[id,actor.tenant_id,store,start,end,input.note])
    const {rows:[impact]}=await db.query(`SELECT count(*)::int AS count FROM interview_booking b
      JOIN interview_slot s ON b.slot_id=s.id WHERE b.store_id=$3 AND b.status='confirmed' AND s.ends_at>now()
      AND s.starts_at<$2 AND s.ends_at>$1`,[start,end,store])
    await audit(db,actor.tenant_id,store,actor.id,'interview.block.add',id,null,{confirmed:impact.count})
    return {id,confirmed:impact.count}
  })
}

export async function removeBlock(db:DB,actor:Actor,store:string,id:string){
  await lockDispatch(db,actor.tenant_id)
  if(!(await db.query('DELETE FROM interview_block WHERE store_id=$1 AND id=$2',[store,id])).rowCount)throw missing()
  await audit(db,actor.tenant_id,store,actor.id,'interview.block.remove',id)
  return {removed:true}
}

export async function requireFree(db:DB,google:InterviewGoogle,store:string,slot:Interval,calendar?:string,required=false){
  const local=await localBlocks(db,store,slot)
  if(local.length||(await googleBusy(db,google,store,slot,undefined,required)).some(busy=>overlaps(busy,slot)))throw new Fault(409,'INTERVIEW_SLOT_BLOCKED','ほかの予定と重なっています。別の空き枠を選んでください。')
  if(calendar&&(await googleBusy(db,google,store,slot,calendar,required)).some(busy=>overlaps(busy,slot))){
    throw new Fault(409,'INTERVIEW_SLOT_BLOCKED','面談担当者のほかの予定と重なっています。別の空き枠を選んでください。')
  }
}
