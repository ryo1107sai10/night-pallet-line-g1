import {createHash} from 'node:crypto'
import {auth,calendar,type calendar_v3} from 'googleapis/build/src/apis/calendar/index.js'
import {z} from 'zod'
import {Fault,seal,unseal,type Config} from './core.js'
import type {OAuth2Client} from 'google-auth-library'

// Request event read/write plus the two existing least-privilege scopes:
// freeBusy.query does not accept calendar.events, and calendarList.get is
// required to identify and isolate the actual owner's primary calendar.
export const eventScope='https://www.googleapis.com/auth/calendar.events'
export const eventOAuthScopes=[eventScope,'https://www.googleapis.com/auth/calendar.events.freebusy','https://www.googleapis.com/auth/calendar.calendarlist.readonly'] as const
export const oauthEventsMarker='__events_oauth_primary__'
export type EventsCredential={tenant_id:string;store_id:string;calendar_id:string;refresh_box:string;linked_by:string|null}
export type EventsOAuthOptions={clientId:string;secret:string;redirectUri:string;key:Buffer;enabled:boolean;stores?:readonly string[]}
type Factories={client:(options:EventsOAuthOptions)=>OAuth2Client;calendar:(client:OAuth2Client)=>calendar_v3.Calendar}
const defaults:Factories={
  client:options=>new auth.OAuth2({clientId:options.clientId,clientSecret:options.secret,redirectUri:options.redirectUri,transporterOptions:{timeout:3500,retry:false}}),
  calendar:client=>calendar({version:'v3',auth:client})
}
const requestOptions={timeout:3500,retry:false}
const primaryID=z.string().trim().toLowerCase().max(250).regex(/^[a-z0-9._+%#-]+@[a-z0-9][a-z0-9.-]*[a-z0-9]$/)
const reconnect=()=>new Fault(409,'GOOGLE_RECONNECT_REQUIRED','Googleカレンダーの認可が失効しました。「Googleカレンダーと連携」から再連携してください。')
const unavailable=()=>new Fault(503,'GOOGLE_UNAVAILABLE','Googleカレンダーとの通信を確認できません。現在の予約を変更せず、時間をおいて再試行してください。',true)
const statusOf=(error:unknown)=>(error as {response?:{status?:number}})?.response?.status
const reasonOf=(error:unknown)=>{
  const data=(error as {response?:{data?:{error?:unknown}}})?.response?.data?.error
  return typeof data==='string'?data:''
}
const context=(c:Pick<EventsCredential,'tenant_id'|'store_id'|'linked_by'|'calendar_id'>)=>'google-events-oauth:'+c.tenant_id+':'+c.store_id+':'+c.linked_by+':'+c.calendar_id

export class GoogleEventsOAuth {
  private readonly keyConfig:Config
  private readonly clients=new Map<string,OAuth2Client>()
  private readonly invalid=new Set<string>()
  constructor(private readonly cfg:Config,private readonly options:EventsOAuthOptions,private readonly factories:Factories=defaults){
    if(options.key.length!==32||options.redirectUri!==cfg.origin+'/interview/google-return.html')throw new Error('Invalid Google events OAuth configuration.')
    this.keyConfig={...cfg,master:options.key}
  }
  allows(store:string){return this.options.enabled&&(!this.options.stores||this.options.stores.includes(store))}
  authorization(state:string,verifier:string){
    return this.factories.client(this.options).generateAuthUrl({
      access_type:'offline',prompt:'consent',scope:[...eventOAuthScopes],state,
      code_challenge_method:'S256' as import('google-auth-library').CodeChallengeMethod,
      code_challenge:createHash('sha256').update(verifier).digest('base64url')
    })
  }
  private async guarded<T>(fn:()=>Promise<T>,credential?:EventsCredential):Promise<T>{
    try{return await fn()}catch(error){
      if(error instanceof Fault)throw error
      if(reasonOf(error)==='invalid_grant'||statusOf(error)===401){
        if(credential){this.clients.delete(credential.refresh_box);if(this.invalid.size>=100)this.invalid.clear();this.invalid.add(credential.refresh_box)}
        throw reconnect()
      }
      throw unavailable()
    }
  }
  private sdk(client:OAuth2Client){return this.factories.calendar(client)}
  private raw(c:EventsCredential){
    if(!c.linked_by)throw reconnect()
    try{return unseal(this.keyConfig,context(c),c.refresh_box)}catch{throw reconnect()}
  }
  protectedCredential(c:Omit<EventsCredential,'refresh_box'>,refresh:string):EventsCredential{
    if(!c.linked_by)throw reconnect()
    return {...c,refresh_box:seal(this.keyConfig,context(c),refresh)}
  }
  private client(c:EventsCredential){
    if(this.invalid.has(c.refresh_box))throw reconnect()
    const cached=this.clients.get(c.refresh_box)
    if(cached)return cached
    const client=this.factories.client(this.options)
    client.setCredentials({refresh_token:this.raw(c)})
    if(this.clients.size>=100)this.clients.clear()
    this.clients.set(c.refresh_box,client)
    return client
  }
  needsReconnect(c:EventsCredential){return this.invalid.has(c.refresh_box)}
  async exchange(code:string,verifier:string,expected?:string){
    return this.guarded(async()=>{
      const client=this.factories.client(this.options)
      const {tokens}=await client.getToken({code,codeVerifier:verifier,redirect_uri:this.options.redirectUri})
      if(!tokens.refresh_token||!tokens.scope||!eventOAuthScopes.every(s=>tokens.scope!.split(' ').includes(s)))
        throw new Fault(422,'GOOGLE_PERMISSION','Googleでカレンダーの予定編集・一覧・空き時間の権限をすべて許可してください。')
      client.setCredentials(tokens)
      const sdk=this.sdk(client)
      const {data:primary}=await sdk.calendarList.get({calendarId:'primary',fields:'id,summary,primary,accessRole'},requestOptions)
      const parsed=primaryID.safeParse(primary.id)
      if(!parsed.success||primary.primary!==true||primary.accessRole!=='owner'||(expected&&parsed.data!==expected))
        throw new Fault(422,'GOOGLE_ACCOUNT_MISMATCH','指定されたGoogleアカウントのメインカレンダーを選んでください。')
      // List only IDs in this capability check; private appointment contents
      // are not copied into Night PRO LINE. The exact primary alias is used.
      await sdk.events.list({calendarId:'primary',maxResults:1,fields:'items(id),nextPageToken'},requestOptions)
      const now=new Date()
      await this.queryBusy(sdk,now,new Date(+now+86400000))
      return {refresh:tokens.refresh_token,calendar:parsed.data,name:primary.summary||parsed.data}
    })
  }
  private async queryBusy(sdk:calendar_v3.Calendar,from:Date,to:Date){
    const {data}=await sdk.freebusy.query({requestBody:{timeMin:from.toISOString(),timeMax:to.toISOString(),items:[{id:'primary'}],calendarExpansionMax:1,groupExpansionMax:1}},requestOptions)
    const results=Object.values(data.calendars??{})
    if(results.length!==1||results[0].errors?.length||!Array.isArray(results[0].busy))throw unavailable()
    const ranges=results[0].busy.map(x=>({starts_at:new Date(x.start??''),ends_at:new Date(x.end??'')}))
    if(ranges.some(r=>!Number.isFinite(+r.starts_at)||!Number.isFinite(+r.ends_at)||r.ends_at<=r.starts_at))throw unavailable()
    return ranges
  }
  async busy(c:EventsCredential,from:Date,to:Date){
    return this.guarded(()=>this.queryBusy(this.sdk(this.client(c)),from,to),c)
  }
  // An internal, primary-calendar-only read helper for the connection check
  // and the dedicated test account. No generic route exposes private events.
  async listEvents(c:EventsCredential,from:Date,to:Date){
    return this.guarded(async()=>{
      const sdk=this.sdk(this.client(c)),items:calendar_v3.Schema$Event[]=[]
      let pageToken:string|undefined
      for(let page=0;page<20;page++){
        const {data}=await sdk.events.list({calendarId:'primary',timeMin:from.toISOString(),timeMax:to.toISOString(),singleEvents:true,showDeleted:false,maxResults:250,pageToken,fields:'nextPageToken,items(id,start,end,status,transparency)'},requestOptions)
        items.push(...(data.items??[]))
        pageToken=data.nextPageToken??undefined
        if(!pageToken)return items
      }
      throw unavailable()
    },c)
  }
  async upsert(c:EventsCredential,eventId:string,range:{starts_at:Date;ends_at:Date}|null,summary?:string){
    await this.guarded(async()=>{
      const sdk=this.sdk(this.client(c)),calendarId='primary'
      const common={calendarId,eventId,sendUpdates:'none' as const}
      if(!range){
        try{await sdk.events.delete(common,requestOptions)}catch(error){if(![404,410].includes(statusOf(error)??0))throw error}
        return
      }
      const event:calendar_v3.Schema$Event={summary:summary??'Night PRO LINE 面談',visibility:'private',
        start:{dateTime:range.starts_at.toISOString()},end:{dateTime:range.ends_at.toISOString()}}
      try{await sdk.events.patch({...common,requestBody:event},requestOptions);return}catch(error){if(![404,410].includes(statusOf(error)??0))throw error}
      try{await sdk.events.insert({calendarId,sendUpdates:'none',requestBody:{id:eventId,...event}},requestOptions)}catch(error){
        if(statusOf(error)!==409)throw error
        await sdk.events.patch({...common,requestBody:event},requestOptions)
      }
    },c)
  }
  async revoke(c:EventsCredential){
    const refresh=this.raw(c),client=this.factories.client(this.options)
    try{await client.revokeToken(refresh)}catch(error){
      if(!['invalid_token','invalid_grant'].includes(reasonOf(error)))throw unavailable()
    }
    this.clients.delete(c.refresh_box);this.invalid.delete(c.refresh_box)
  }
}

export function googleEventsFromEnvironment(cfg:Config,clientId?:string,secret?:string){
  const enabled=process.env.GOOGLE_CALENDAR_EVENTS_OAUTH_ENABLED
  if(enabled!==undefined&&!['true','false',''].includes(enabled))throw new Error('GOOGLE_CALENDAR_EVENTS_OAUTH_ENABLED must be true or false.')
  const key=process.env.GOOGLE_CALENDAR_TOKEN_KEY
  if(!key&&enabled!=='true')return undefined
  const redirectUri=process.env.GOOGLE_CALENDAR_REDIRECT_URI
  // A separately registered client can be piloted without replacing the
  // existing read-only OAuth client's credentials and grants.
  const eventsClient=process.env.GOOGLE_CALENDAR_EVENTS_CLIENT_ID
  const eventsSecret=process.env.GOOGLE_CALENDAR_EVENTS_CLIENT_SECRET
  if(!!eventsClient!==!!eventsSecret)throw new Error('Configure both Google events OAuth client credentials together.')
  clientId=eventsClient||clientId;secret=eventsSecret||secret
  if(!clientId||!secret||!redirectUri||!key)throw new Error('Google events OAuth requires client ID, secret, redirect URI and token encryption key.')
  const stores=process.env.GOOGLE_CALENDAR_EVENTS_OAUTH_STORES
  return new GoogleEventsOAuth(cfg,{clientId,secret,redirectUri,key:Buffer.from(key,'base64'),enabled:enabled==='true',
    stores:stores?z.array(z.uuid()).min(1).max(200).refine(ids=>new Set(ids).size===ids.length).parse(JSON.parse(stores)):undefined})
}
