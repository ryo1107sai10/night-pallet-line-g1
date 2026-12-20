import {acknowledgeProbe,takeProbe} from './line-probe.js'
import {activeIntake,intakePhrase} from './recruitment-intake.js'
import {lineMessage,type RichFormat} from '../public/studio/message-format.mjs'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { lockDispatch } from './dispatch-lock.js'
import { recordInboxEvent } from './inbox.js'
import type pg from 'pg'
import { z } from 'zod'
import { LineModuleAPI, moduleWebhookPath, requireModule } from './line-module.js'
import {
  type Actor, type Config, type DB, type Route, type LineModuleConfig, Fault, audit, conflict, digest, keyed,
  looseId, missing, newId, purpose, revision, route, scope, seal, text, token,
  tx, unseal, userId, uuid,
} from './core.js'

const httpsUrl = z.url().max(500).refine(value => {
  const url = new URL(value)
  return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
})
const credentialFields = {
  access_token: z.string().regex(/^[\x21-\x7e]{15,4096}$/),
  channel_secret: z.string().regex(/^[0-9a-f]{32}$/i),
  token_type: z.enum(['console', 'v2.1']),
}
const credentialsSchema = z.strictObject(credentialFields)
export const connectionSchema = z.strictObject({
  label: text(100), purpose: z.enum(['customer','recruitment','shared']), owner_name: text(160),
  provider_id: z.string().trim().max(80).nullish().transform(value=>value||undefined), messaging_id: looseId,
  bot_user_id: userId.optional(), account_type: z.enum(['unverified','verified','premium']),
  existing_tools: z.string().trim().max(300).optional(),
  existing_webhook: httpsUrl.optional(), management_authority: text(160), ...credentialFields,
})
export const replaceCredentialsSchema = credentialsSchema.extend({ revision, reason: text(200) })
export const consoleSchema = z.strictObject({ revision, reason: text(200),
  ownership_verified: z.boolean(), provider_verified: z.boolean(), redelivery_enabled: z.boolean(),
  auto_reply_checked: z.boolean(), non_developer: z.boolean(), delivery_confirmed: z.boolean(),
})
type Credentials = z.infer<typeof credentialsSchema>
type SendCredentials = Credentials | {module:LineModuleConfig;bot:string}
type Checks = {
  ownership_verified?: boolean; provider_verified?: boolean; redelivery_enabled?: boolean;
  auto_reply_checked?: boolean; non_developer?: boolean; delivery_confirmed?: boolean;
  token_verified?: boolean; webhook_verified?: boolean;
}
export type Channel = Route & {
  label: string; purpose: 'customer' | 'recruitment' | 'shared'; owner_name: string; provider_id: string | null;
  bot_user_id: string; account_type: string | null;
  existing_tools: string | null; existing_webhook: string | null; management_authority: string;
  credentials: string | null; checks: Checks; stopped: boolean; revision: number; generation: number;
  basic_id:string|null; module_status:'attached'|'active'|'standby'|'detached'|'suspended'|null; module_status_at:Date|null;
}
type ConnectionState = Pick<Channel,'module_channel_id'|'module_status'|'checks'|'disconnected_at'>
export const channelTestReady = (c:ConnectionState) => !c.disconnected_at && !!(c.checks.ownership_verified && c.checks.token_verified && c.checks.webhook_verified &&
  (c.module_channel_id ? c.module_status==='active' :
    c.checks.provider_verified && c.checks.redelivery_enabled && c.checks.auto_reply_checked))
export const testDeliveryConfirmed = (c:ConnectionState) => channelTestReady(c) && c.checks.delivery_confirmed===true
export const messagingReady = (c:ConnectionState) => testDeliveryConfirmed(c) &&
  (!!c.module_channel_id || c.checks.non_developer===true)
// 接続済み判定は Messaging API の検収だけで決まる（本人確認はトークン方式）。
export const channelReady = (c:Channel) => messagingReady(c)

// A user who was already a friend before the webhook was connected has no
// follow event in our database. Accept the relationship inferred from a real
// one-to-one message only within LINE's seven-day message window. Never let
// inference override a recorded block, even if a newer message is received.
export async function automaticRelationshipReady(db:DB,c:Channel,userKeyValue:string) {
  const {rows:[proof]}=await db.query<{kind:string|null;following:boolean|null;recent_message:boolean}>(`SELECT
    (SELECT kind FROM webhook_event WHERE channel_id=$1 AND user_key=$2 AND occurred_at<=now()
      AND kind IN ('follow','refollow','unfollow') ORDER BY occurred_at DESC,(kind='unfollow') DESC LIMIT 1) AS kind,
    (SELECT following FROM channel_relationship WHERE channel_id=$1 AND user_key=$2) AS following,
    EXISTS (SELECT 1 FROM webhook_event WHERE channel_id=$1 AND user_key=$2 AND generation=$3
      AND kind='message' AND occurred_at BETWEEN now()-interval '7 days' AND now()) AS recent_message`,
    [c.id,userKeyValue,c.generation])
  return proof.kind!=='unfollow'&&proof.following!==false&&
    (proof.kind==='follow'||proof.kind==='refollow'||(proof.following===true&&proof.recent_message))
}

export async function channel(db: DB, id: string) {
  const { rows: [row] } = await db.query<Channel>(`SELECT c.*,r.messaging_id,r.module_channel_id,r.module_bot_id FROM channel c
    JOIN channel_route r ON c.id=r.id WHERE c.id=$1`, [id])
  if (!row) throw missing()
  return row
}

const secretContext = (c: Pick<Route,'tenant_id'|'store_id'|'id'>) => `line:${c.tenant_id}:${c.store_id}:${c.id}`
export function channelCredentials(cfg: Config, c: Channel):SendCredentials {
  if (c.disconnected_at) throw missing()
  if (c.module_channel_id) {
    const module = requireModule(cfg)
    if (c.module_channel_id!==module.id) throw lineUnavailable()
    return {module,bot:c.bot_user_id}
  }
  return credentialsSchema.parse(JSON.parse(unseal(cfg, secretContext(c), c.credentials!)))
}

export async function createChannel(db: DB, cfg: Config, actor: Actor, store: string,
  data: z.infer<typeof connectionSchema> & {bot_user_id:string;basic_id?:string|null}) {
  const c = { id: newId(), tenant_id: actor.tenant_id, store_id: store, messaging_id: data.messaging_id }
  await db.query('INSERT INTO channel_route(id,tenant_id,store_id,messaging_id) VALUES($1,$2,$3,$4)',
    [c.id,c.tenant_id,c.store_id,c.messaging_id])
  const { access_token, channel_secret, token_type } = data
  await db.query(`INSERT INTO channel(id,tenant_id,store_id,label,purpose,owner_name,provider_id,
    bot_user_id,account_type,existing_webhook,existing_tools,management_authority,credentials,basic_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [c.id,c.tenant_id,c.store_id,data.label,data.purpose,data.owner_name,data.provider_id??null,
      data.bot_user_id,data.account_type,data.existing_webhook ?? null,data.existing_tools ?? null,
      data.management_authority,seal(cfg,secretContext(c),JSON.stringify({access_token,channel_secret,token_type})),data.basic_id??null])
  await audit(db,c.tenant_id,c.store_id,actor.id,'line.register',c.id)
  return { id: c.id }
}

export async function replaceCredentials(db: DB, cfg: Config, actor: Actor, c: Channel,
  data: z.infer<typeof replaceCredentialsSchema>) {
  if (c.module_channel_id) throw missing()
  const { access_token, channel_secret, token_type, reason } = data
  const update = await db.query(`UPDATE channel SET credentials=$2, generation=generation+1,
    checks=checks-'token_verified'-'webhook_verified'-'delivery_confirmed', revision=revision+1 WHERE id=$1 AND revision=$3`,
    [c.id,seal(cfg,secretContext(c),JSON.stringify({access_token,channel_secret,token_type})),data.revision])
  if (!update.rowCount) throw conflict()
  await audit(db,c.tenant_id,c.store_id,actor.id,'line.rotate_credentials',c.id,reason)
}

const testerLifetime = "interval '2 hours'"

// A signed chat message can arrive before tester verification, within the same invitation.
export const connectionTestEvent = `e.channel_id=t.channel_id AND e.user_key=t.user_key AND e.generation=t.generation
  AND t.verified_at IS NOT NULL
  AND ((e.kind='message' AND e.received_at>=t.expires_at-${testerLifetime}
      AND e.occurred_at>=t.expires_at-${testerLifetime})
    OR (e.kind='follow' AND e.received_at>=t.verified_at AND e.occurred_at>=t.verified_at))
  AND e.received_at<=least(t.expires_at,now()) AND e.occurred_at<=least(t.expires_at,now())`

type Evidence = {tester_verified:boolean;receive_verified:boolean;send_accepted:boolean}
// テスター本人確認はメッセージ方式（接続テスト {code}）で verified_at が立つ。
const testerVerified = `EXISTS(SELECT 1 FROM tester WHERE channel_id=c.id AND generation=c.generation AND verified_at IS NOT NULL)`
const evidenceColumns = `${testerVerified} AS tester_verified,
    (EXISTS(SELECT 1 FROM tester t JOIN webhook_event e ON ${connectionTestEvent}
      WHERE t.channel_id=c.id AND t.generation=c.generation) OR EXISTS(SELECT 1 FROM line_probe p
      WHERE p.channel_id=c.id AND p.generation=c.generation AND p.received_at IS NOT NULL)) AS receive_verified,
    EXISTS(SELECT 1 FROM test_send j WHERE j.channel_id=c.id AND j.generation=c.generation AND j.status='accepted'
      AND j.scenario_id IS NULL AND j.source_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM line_probe p WHERE p.id=j.id AND p.completed_at IS NULL)) AS send_accepted`

export async function evidence(db:DB,c:Channel) {
  const {rows:[result]}=await db.query<Evidence>(`SELECT ${evidenceColumns}
    FROM (VALUES($1::uuid,$2::integer)) AS c(id,generation)`,[c.id,c.generation])
  return result
}

function verifiedConnection(c:ConnectionState,checks:Checks & Evidence) {
  if (c.disconnected_at) return false
  if (c.module_channel_id) return messagingReady(c) && checks.receive_verified && checks.send_accepted
  const base = ['ownership_verified','provider_verified','redelivery_enabled','auto_reply_checked','non_developer',
    'token_verified','webhook_verified','receive_verified','send_accepted','delivery_confirmed']
  if (!base.every(key=>checks[key as keyof typeof checks]===true)) return false
  // 本人確認はテスター確認（メッセージ方式）の実績で判定する。
  return checks.tester_verified===true
}

export async function connectionProgress(db:DB,connection?:string) {
  const {rows}=await db.query<ConnectionState & Evidence & {id:string;store_id:string}>(`SELECT
    c.id,c.store_id,c.checks,c.module_status,r.module_channel_id,${evidenceColumns}
    FROM channel c JOIN channel_route r ON r.id=c.id
    WHERE c.disconnected_at IS NULL AND ($1::uuid IS NULL OR c.id=$1) ORDER BY c.label,c.id`,[connection ?? null])
  return rows.map(({id,store_id,...state})=>({id,store_id,verified:verifiedConnection(state,{...state.checks,...state})}))
}

export async function summary(db: DB, cfg: Config, c: Channel) {
  const { credentials, module_bot_id, ...safe } = c
  const checks = { ...c.checks, ...await evidence(db,c) }
  const complete = verifiedConnection(c,checks)
  return { ...safe, checks, status: complete ? 'connected' : 'pending',
    webhook_url: cfg.origin + (c.module_channel_id ? moduleWebhookPath : '/api/v1/webhooks/line/' + c.id),
  }
}

export type LineQuota = {limit:number|null;used:number}

// Only these coarse outcomes can enter the operator-facing log. Never retain LINE
// payloads, Webhook destinations, access tokens or customer identifiers.
export type LineIssue='token_rejected'|'wrong_channel'|'bot_unavailable'|'wrong_bot'|
  'webhook_read'|'webhook_url'|'webhook_off'|'webhook_test'|'token_first'|'busy'|'unavailable'
type ReportIssue=(reason:LineIssue)=>void
function checkAvailability(response:Response,report?:ReportIssue){
  if(response.status===429||response.status>=500){
    report?.(response.status===429?'busy':'unavailable')
    throw lineUnavailable()
  }
}

export class LineAPI {
  readonly modules:LineModuleAPI
  constructor(private request: typeof fetch = fetch) {
    this.modules = new LineModuleAPI(request)
  }

  private async headers(cred:SendCredentials) {
    return 'module' in cred ? this.modules.headers(cred.module,cred.bot) : { Authorization:'Bearer '+cred.access_token }
  }
  private async call(path: string, options: RequestInit = {}) {
    const operation=path.startsWith('/v2/bot/message/quota')?'quota':
      path==='/v2/bot/message/push'?'push':null
    try {
      const response=await this.request('https://api.line.me' + path, {
        ...options, redirect: 'error', signal: AbortSignal.timeout(6000),
      })
      // Per-recipient 400 errors and accepted retry responses are handled in
      // delivery history. Report only operational failures, never URLs,
      // tokens, message bodies, IDs or response payloads.
      if(operation&&([401,403,429].includes(response.status)||response.status>=500))
        console.warn(JSON.stringify({severity:'WARNING',event:'integration_failure',provider:'line',operation,status:response.status}))
      return response
    } catch {
      if(operation)console.warn(JSON.stringify({severity:'WARNING',event:'integration_failure',provider:'line',operation,reason:'network'}))
      throw new Fault(502,'LINE_UNAVAILABLE','LINEとの通信結果を確認できません。',true)
    }
  }

  async botIdentityForChannel(messagingId: string, cred: Credentials, report?:ReportIssue) {
    const endpoint = '/oauth2/v2.1/verify?' + new URLSearchParams({ access_token: cred.access_token })
    const verified = await (cred.token_type === 'v2.1'
      ? this.call(endpoint)
      : this.call('/v2/oauth/verify',{method:'POST',body:new URLSearchParams({access_token:cred.access_token})}))
    checkAvailability(verified,report)
    if (!verified.ok) {report?.('token_rejected');return null}
    if (String((await verified.json()).client_id) !== messagingId) {report?.('wrong_channel');return null}
    const bot = await this.call('/v2/bot/info', { headers: { Authorization: 'Bearer ' + cred.access_token } })
    checkAvailability(bot,report)
    if (!bot.ok) {report?.('bot_unavailable');return null}
    const payload=await bot.json()
    const identity = userId.safeParse(payload.userId)
    if(!identity.success){report?.('bot_unavailable');return null}
    const basic=z.string().regex(/^@[a-zA-Z0-9._-]{1,30}$/).safeParse(payload.basicId)
    return {userId:identity.data,basicId:basic.success?basic.data:null}
  }

  async botIdForChannel(messagingId: string, cred: Credentials) {
    return (await this.botIdentityForChannel(messagingId,cred))?.userId??null
  }

  async checkToken(c: Channel, cred: SendCredentials) {
    if ('module' in cred) return (await this.modules.bot(cred.module,cred.bot)).userId===c.bot_user_id
    return !!c.messaging_id && await this.botIdForChannel(c.messaging_id,cred) === c.bot_user_id
  }

  async checkWebhook(cred: SendCredentials, expected: string, report?:ReportIssue) {
    if ('module' in cred) return false
    const authorization = { Authorization: 'Bearer ' + cred.access_token }
    const settings = await this.call('/v2/bot/channel/webhook/endpoint', { headers: authorization })
    checkAvailability(settings,report)
    if (!settings.ok) {report?.([401,403].includes(settings.status)?'token_rejected':'webhook_read');return false}
    const configured = await settings.json()
    if (configured.endpoint !== expected) {report?.('webhook_url');return false}
    if (configured.active !== true) {report?.('webhook_off');return false}
    const result = await this.call('/v2/bot/channel/webhook/test', { method: 'POST',
      headers: { ...authorization, 'Content-Type': 'application/json' }, body: '{}' })
    checkAvailability(result,report)
    if(result.ok && (await result.json()).success === true)return true
    report?.('webhook_test')
    return false
  }

  async quota(cred: SendCredentials):Promise<LineQuota> {
    const headers = await this.headers(cred)
    const [limit,consumption] = await Promise.all([
      this.call('/v2/bot/message/quota',{headers}), this.call('/v2/bot/message/quota/consumption',{headers}),
    ])
    if (!limit.ok || !consumption.ok) throw lineUnavailable()
    const ceiling = z.discriminatedUnion('type',[
      z.object({type:z.literal('none')}),z.object({type:z.literal('limited'),value:z.int().nonnegative()}),
    ]).parse(await limit.json())
    const used = z.object({totalUsage:z.int().nonnegative()}).parse(await consumption.json()).totalUsage
    return {limit:ceiling.type==='none'?null:ceiling.value,used}
  }

  async makeRecruitmentMenu(cred:SendCredentials,variant:'normal'|'booked',png:Uint8Array){
    const menu={size:{width:1200,height:405},selected:true,name:'Night PRO LINE 採用 '+(variant==='normal'?'面談予約':'予約確認'),
      chatBarText:variant==='normal'?'対面面談の予約':'面談予約の確認',areas:[{bounds:{x:0,y:0,width:1200,height:405},
        action:{type:'postback',data:'action=interview_link'}}]}
    const headers=await this.headers(cred)
    const result=await this.call('/v2/bot/richmenu',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(menu)})
    if(!result.ok)throw new Fault(502,'RICH_MENU_CREATE_FAILED','LINEでリッチメニューを作成できませんでした。')
    const id=z.object({richMenuId:z.string().regex(/^richmenu-[0-9a-f]{32}$/i)}).parse(await result.json()).richMenuId
    // The data host is the official LINE image-upload endpoint, not the Messaging API host.
    const content=await this.request('https://api-data.line.me/v2/bot/richmenu/'+encodeURIComponent(id)+'/content',{
      method:'POST',headers:{...headers,'Content-Type':'image/png'},body:Buffer.from(png),redirect:'error',signal:AbortSignal.timeout(6000),
    }).catch(()=>null)
    if(!content?.ok)throw new Fault(502,'RICH_MENU_IMAGE_FAILED','LINEのメニュー画像の登録が確認できません。再試行前にLINE側の作成状態を確認してください。')
    return id
  }

  async userRichMenu(cred:SendCredentials,user:string){
    const response=await this.call('/v2/bot/user/'+encodeURIComponent(user)+'/richmenu',{headers:await this.headers(cred)})
    if(response.status===404)return null
    if(!response.ok)throw new Fault(502,'MENU_READ_FAILED','LINEで現在の表示メニューを確認できませんでした。')
    return z.object({richMenuId:z.string().regex(/^richmenu-[0-9a-f]{32}$/i)}).parse(await response.json()).richMenuId
  }

  async richMenuExists(cred:SendCredentials,id:string){
    const response=await this.call('/v2/bot/richmenu/'+encodeURIComponent(id),
      {headers:await this.headers(cred)})
    if(response.status>=500||response.status===429)throw lineUnavailable()
    return response.ok
  }

  async bindRichMenu(cred:SendCredentials,user:string,id:string|null){
    const endpoint='/v2/bot/user/'+encodeURIComponent(user)+'/richmenu'
    const response=await this.call(id?endpoint+'/'+encodeURIComponent(id):endpoint,{
      method:id?'POST':'DELETE',headers:await this.headers(cred),
    })
    return {ok:response.ok||!id&&response.status===404,retry:response.status>=500||response.status===429}
  }

  async push(cred: SendCredentials, recipient: string, attemptID: string, testBody='Night PRO LINEの接続テストです。',rich?:RichFormat,quickReplies?:{label:string;text:string}[],interviewRequest?:string,probe?:string) {
    const authorization = 'module' in cred ? await this.headers(cred) : {Authorization:'Bearer '+cred.access_token}
    const response = await this.call('/v2/bot/message/push', { method: 'POST',
      headers: { ...authorization, 'Content-Type': 'application/json',
        'X-Line-Retry-Key': attemptID },
      body: JSON.stringify({ to: recipient, messages: [probe?{type:'template',altText:'Night PRO LINEの接続テストです。トークで受信を確認してください。',
        template:{type:'buttons',text:'Night PRO LINEの接続テストです。\nこの公式LINEの管理・開発権限がない一般LINEで受け取った場合だけ、ボタンを押してください。',
          actions:[{type:'postback',label:'メッセージが届きました',data:probe,displayText:'一般LINEで受信しました'}]}}:interviewRequest?{type:'template',altText:'面談手続きの確認',template:{type:'buttons',text:testBody.slice(0,160),
        actions:[{type:'postback',label:'この内容を確定',data:'action=interview_request_confirm&request='+interviewRequest},
          {type:'postback',label:'拒否する',data:'action=interview_request_reject&request='+interviewRequest}]}}:{...lineMessage(testBody,rich),...(quickReplies?.length?{
        quickReply:{items:quickReplies.map(a=>({type:'action',action:{type:'message',label:a.label,text:a.text}}))}
      }:{})}] }),
    })
    const acceptedId = response.headers.get('x-line-accepted-request-id')
    const requestId = response.headers.get('x-line-request-id')
    if (response.ok || (response.status === 409 && acceptedId)) {
      return { status: 'accepted', requestId: acceptedId ?? requestId }
    }
    if (response.status >= 500) return { status: 'unknown', requestId }
    return { status: 'failed', requestId, authError: [401,403].includes(response.status), statusCode: response.status }
  }
}

const lineUnavailable = () => new Fault(502,'LINE_UNAVAILABLE','LINEとの通信結果を確認できません。',true)
const signatureError = () => new Fault(401,'INVALID_WEBHOOK','Webhookを確認できません。')
const moduleUserId = z.union([userId,z.string().regex(/^LU[0-9a-f]{32}-U[0-9a-f]{32}$/i)])
const eventSchema = z.object({ webhookEventId: text(100), type: text(100), timestamp: z.int().min(0).max(8640000000000000),
  mode:z.enum(['active','standby']).optional(),
  module:z.object({type:z.string(),botId:userId}).optional(),
  follow:z.object({isUnblocked:z.boolean().optional()}).optional(),
  message:z.object({type:z.string().max(100),id:z.string().max(100).optional(),text:z.string().optional()}).optional(),
  postback:z.object({data:text(500)}).optional(),
  unsend:z.object({messageId:z.string().max(100)}).optional(),
  source: z.object({ type: z.string(), userId: moduleUserId.optional() }).optional(),
})
const webhookSchema = z.object({ destination: userId, events: z.array(eventSchema).max(500) })
export const userKey = (cfg: Config, c: Channel, user: string) => keyed(cfg,`line-user:${c.id}:${user}`)

function decodeWebhook(raw:Buffer,signature:string,secret:string) {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(signature)) throw signatureError()
  const expected = createHmac('sha256',secret).update(raw).digest()
  if (!timingSafeEqual(expected,Buffer.from(signature,'base64'))) throw signatureError()
  let payload:unknown
  try { payload=JSON.parse(raw.toString('utf8')) } catch { throw signatureError() }
  const parsed=webhookSchema.safeParse(payload)
  if (!parsed.success) throw signatureError()
  return parsed.data
}

export async function receiveWebhook(pool:pg.Pool,cfg:Config,id:string,raw:Buffer,signature:string) {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(signature)) throw signatureError()
  return tx(pool,async db=>{
    const r=await route(db,id)
    if (r.module_channel_id) throw missing()
    await scope(db,r.tenant_id,r.store_id)
    await lockDispatch(db,r.tenant_id)
    const c=await channel(db,id)
    if(c.disconnected_at) return
    const cred=channelCredentials(cfg,c)
    if ('module' in cred) throw signatureError()
    const payload=decodeWebhook(raw,signature,cred.channel_secret)
    if (payload.destination!==c.bot_user_id) throw signatureError()
    const probe={queued:false}
    const ordinary=await recordWebhookEvents(db,cfg,c,payload.events,await inboxEnabled(db,c.store_id),probe)
    if(ordinary||probe.queued)return {...r,ordinary,probe:probe.queued}
  })
}

export async function receiveModuleWebhook(pool:pg.Pool,cfg:Config,raw:Buffer,signature:string) {
  const module=requireModule(cfg)
  const payload=decodeWebhook(raw,signature,module.secret)
  if (!payload.events.length) return
  return tx(pool,async db=>{
    const {rows:[r]}=await db.query<Route>('SELECT * FROM channel_route WHERE module_channel_id=$1 AND module_bot_id=$2 AND disconnected_at IS NULL',
      [module.id,payload.destination])
    if (!r) return
    await scope(db,r.tenant_id,r.store_id)
    await lockDispatch(db,r.tenant_id)
    const c=await channel(db,r.id)
    if(c.disconnected_at) return
    const inbox=await inboxEnabled(db,c.store_id)
    const events=payload.events.sort((a,b)=>a.timestamp-b.timestamp)
    let requestedLink=false
    for (const event of events) {
      if (event.timestamp>Date.now()+5*60000 || !event.mode || event.timestamp<+(c.module_status_at ?? 0)) continue
      if (event.module && event.module.botId!==c.bot_user_id) continue
      const state=event.module?.type==='detached'?'detached':
        event.type==='botSuspended'?'suspended':
        event.type==='deactivated'||event.mode==='standby'?'standby':'active'
      if (c.module_status==='detached' || c.module_status==='suspended' && state!=='detached' && event.type!=='botResumed') continue
      if (state!==c.module_status) {
        const interrupted=state!=='active'
        const {rows:[updated]}=await db.query<Pick<Channel,'checks'|'generation'|'module_status_at'>>(`UPDATE channel
          SET module_status=$2,module_status_at=$3,revision=revision+1,generation=generation+CASE WHEN $4 THEN 1 ELSE 0 END,
            checks=CASE WHEN $4 THEN checks-'webhook_verified'-'delivery_confirmed'
              ELSE checks || '{"webhook_verified":true}'::jsonb END WHERE id=$1 RETURNING checks,generation,module_status_at`,
        [r.id,state,new Date(event.timestamp),interrupted])
        Object.assign(c,updated,{module_status:state})
      } else if (state==='active' && !c.checks.webhook_verified) {
        await db.query(`UPDATE channel SET checks=checks || '{"webhook_verified":true}'::jsonb,revision=revision+1 WHERE id=$1`,[r.id])
        c.checks.webhook_verified=true
      }
      if ((state==='active' && !['module','activated','botResumed'].includes(event.type)) ||
        (state==='standby' && event.type==='unsend')) {
        if (await recordWebhookEvents(db,cfg,c,[event],inbox)) requestedLink=true
      }
    }
    if (requestedLink) return r
  })
}

async function inboxEnabled(db:DB,store:string) {
  const {rows:[row]}=await db.query<{inbox_enabled:boolean}>('SELECT inbox_enabled FROM store WHERE id=$1',[store])
  return row.inbox_enabled
}

async function recordWebhookEvents(db:DB,cfg:Config,c:Channel,events:z.infer<typeof eventSchema>[],inbox:boolean,probe?:{queued:boolean}) {
  let requestedLink=false
  const intake=c.purpose==='recruitment'?await activeIntake(db,c):undefined
  for (const event of events) {
    if (event.timestamp>Date.now()+5*60000) continue
    const source=event.source?.type==='user' ? event.source.userId : undefined
    const user=source && (c.module_channel_id || userId.safeParse(source).success) ? source : undefined
    const key=user ? userKey(cfg,c,user) : null
    let kind=event.type==='follow'&&event.follow?.isUnblocked?'refollow':event.type
    // LINE's isUnblocked flag is not guaranteed to be exact. For the intake
    // feature we can also recognize a preceding recorded block.
    if(kind==='follow'&&intake&&key){
      const {rows:[prior]}=await db.query<{kind:string}>(`SELECT kind FROM webhook_event WHERE channel_id=$1 AND user_key=$2 AND generation=$3
        AND kind IN ('follow','refollow','unfollow') AND occurred_at<$4 ORDER BY occurred_at DESC,(kind='unfollow') DESC LIMIT 1`,[c.id,key,c.generation,new Date(event.timestamp)])
      if(prior?.kind==='unfollow')kind='refollow'
    }
    const phrase=event.message?.type==='text'?event.message.text?.trim():null
    if(probe&&(kind==='postback'||(kind==='message'&&phrase&&(phrase.startsWith('接続テスト ')||phrase.startsWith('テスト'))))){
      const code=kind==='message'&&(phrase?.match(/^接続テスト (E-[A-Za-z0-9_-]{43})$/)?.[1]??
        phrase?.normalize('NFKC').match(/^テスト\s+([0-9]{6})$/)?.[1])
      const receipt=kind==='postback'?event.postback?.data:undefined
      if(code||receipt?.startsWith('npl.receipt.')){
        if(user&&key&&event.mode!=='standby'&&channelTestReady(c)&&cfg.external){
          const when=new Date(event.timestamp)
          if(code){
            if(await takeProbe(db,cfg,c,user,key,code,event.webhookEventId,when))probe.queued=true
          }else if(receipt)await acknowledgeProbe(db,cfg,c,key,receipt,when)
        }
        continue
      }
    }
    const stopSignal=phrase==='全配信停止'?'all':phrase==='販促停止'?'marketing':null
    // postback は認識した action と、実在する流入元IDだけを保存する（生データは保存しない）。
    const params=kind==='postback'&&event.postback?new URLSearchParams(event.postback.data):null
    const actionParam=params?.get('action')
    let action:string|null=actionParam==='interview_link'||actionParam==='customer_link'?actionParam:
      kind==='message'&&user&&phrase==='面談予約'&&c.purpose!=='customer'?'interview_link':null
    const requestParam=params?.get('request')
    const interviewRequest=key&&c.purpose!=='customer'&&requestParam&&uuid.safeParse(requestParam).success&&
      (actionParam==='interview_request_confirm'||actionParam==='interview_request_reject')?requestParam:null
    if(interviewRequest) action=actionParam as 'interview_request_confirm'|'interview_request_reject'
    let sourceId:string|null=null
    const typedSource=kind==='message'&&user?phrase?.match(/^(面談予約|来店予約) ([0-9a-f-]{36})$/i):null
    if(typedSource){
      const requested=typedSource[1]==='面談予約'?'interview_link':'customer_link'
      const use=requested==='interview_link'?'recruitment':'customer'
      if((c.purpose==='shared'||c.purpose===use)&&uuid.safeParse(typedSource[2]).success){
        const {rows:[entry]}=await db.query<{active:boolean}>(`SELECT w.active AND s.sources_enabled AS active
          FROM workflow_source w JOIN store s ON s.id=w.store_id
          WHERE w.id=$1 AND w.channel_id=$2 AND w.purpose=$3`,[typedSource[2],c.id,use])
        // Only a real route for this OA and purpose is recognized. A stopped
        // tracking route still permits ordinary booking, without attribution.
        if(entry){action=requested;if(entry.active)sourceId=typedSource[2]}
      }
    }else{
      const sourceParam=params?.get('source')
      if ((action==='interview_link'||action==='customer_link')&&sourceParam&&uuid.safeParse(sourceParam).success) {
        // Existing postback links remain usable when a source is unrecognized.
        const {rowCount}=await db.query('SELECT 1 FROM workflow_source WHERE id=$1 AND channel_id=$2 AND purpose=$3 AND active',
          [sourceParam,c.id,action==='interview_link'?'recruitment':'customer'])
        if (rowCount) sourceId=sourceParam
      }
    }
    // 兼用OAでは action が用途の振り分けそのものになるため、どちらのリンク postback でも宛先を封緘する（フェーズ4）。
    // 採用OAの友だち追加でも宛先を封緘する: 採用シナリオの実配信（026）が follow を起点に
    // workflow_contact を登録し、応募者を特定するために必要（従来は postback 時のみ封緘していた）。
    const captured=intake&&key&&kind==='message'&&!stopSignal&&!action&&!phrase?.startsWith('接続テスト ')
      ? await intakePhrase(db,cfg,c,event.webhookEventId,key,phrase??null,event.timestamp):null
    const intakeFollow=!!intake&&['follow','refollow'].includes(kind)
    const recipient=key&&user&&(captured||(['customer','recruitment'].includes(c.purpose)&&['follow','refollow'].includes(kind))||
      (!!interviewRequest)||(c.purpose==='recruitment'&&action==='interview_link')||
      (c.purpose==='customer'&&action==='customer_link')||
      (c.purpose==='shared'&&(action==='interview_link'||action==='customer_link')))
      ? seal(cfg,'webhook:'+c.id+':'+event.webhookEventId,user) : null
    const eventPurpose=c.purpose==='shared'?'unclassified':c.purpose
    // テスター本人確認はメッセージ方式（接続テスト {code}）で行う。
    const test=phrase?.match(/^接続テスト ([A-Za-z0-9_-]{43})$/)
    const written=await db.query(`INSERT INTO webhook_event(tenant_id,store_id,channel_id,event_id,generation,
      occurred_at,kind,purpose,user_key,recipient_box,stop_signal,action,source_id,intake_phrase_box,interview_request_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      ON CONFLICT(channel_id,event_id) DO NOTHING`,
    [c.tenant_id,c.store_id,c.id,event.webhookEventId,c.generation,new Date(event.timestamp),test?'test_link':kind,eventPurpose,key,recipient,stopSignal,action,sourceId,captured,interviewRequest])
    if (!written.rowCount || !key || !user) continue
    if (recipient && (action && (kind==='message'||kind==='postback')||captured||intakeFollow) &&
        Date.now()-event.timestamp<10*60000) requestedLink=true
    if (test) {
      const hash=digest(test[1])
      await db.query(`UPDATE tester SET verified_at=now(),user_key=$2,recipient=$3 WHERE code_hash=$1 AND channel_id=$4
        AND generation=$5 AND expires_at>now() AND verified_at IS NULL`,[hash,key,seal(cfg,'tester:'+hash,user),c.id,c.generation])
    } else if (kind==='message'&&inbox||kind==='unsend') {
      await recordInboxEvent(db,cfg,c,key,user,{kind,messageId:event.message?.id,messageType:event.message?.type,
        body:event.message?.type==='text'?event.message.text:undefined,unsent:event.unsend?.messageId,when:new Date(event.timestamp)},inbox)
    }
  }
  return requestedLink
}

export async function issueTester(db: DB, actor: Actor, c: Channel, usage: z.infer<typeof purpose>) {
  if (c.purpose !== 'shared' && c.purpose !== usage) throw missing()
  if (!c.checks.ownership_verified || (c.module_channel_id ? c.module_status==='detached'||c.module_status==='suspended' :
    !c.checks.provider_verified)) {
    throw new Fault(409,'CONSOLE_CHECKS_REQUIRED','公式LINEの管理権限とチャネルの所属先を確認してください（プロバイダーIDの入力は不要です）。')
  }
  const id = newId()
  const code = token()
  const result = await db.query(`INSERT INTO tester (id,tenant_id,store_id,channel_id,generation,purpose,
    code_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,now()+${testerLifetime}) RETURNING expires_at`,
    [id,c.tenant_id,c.store_id,c.id,c.generation,usage,digest(code)])
  await audit(db,c.tenant_id,c.store_id,actor.id,'line.tester_invite',id,null,{purpose:usage})
  return { id, code, expires_at: result.rows[0].expires_at }
}

export async function queueTest(db: DB, actor: Actor, c: Channel, testerId: string, key: string) {
  const { rows: [previous] } = await db.query(`SELECT id,tester_id,status FROM test_send
    WHERE scenario_id IS NULL AND source_id IS NULL AND channel_id=$1 AND actor_id=$2 AND operation_key=$3`,[c.id,actor.id,key])
  if (previous) {
    if (previous.tester_id !== testerId) throw conflict()
    return { id: previous.id, status: previous.status }
  }
  const { rows: [tester] } = await db.query(`SELECT * FROM tester WHERE id=$1 AND channel_id=$2
    AND generation=$3 AND verified_at IS NOT NULL AND expires_at>now() FOR UPDATE`,[testerId,c.id,c.generation])
  if (!tester) throw missing()
  const existing = await db.query('SELECT id,status,scenario_id,source_id FROM test_send WHERE tester_id=$1', [testerId])
  if (existing.rows[0]?.scenario_id||existing.rows[0]?.source_id) throw conflict()
  if (existing.rowCount) return {id:existing.rows[0].id,status:existing.rows[0].status}
  const { rows: [e] } = await db.query(`SELECT EXISTS(SELECT 1 FROM webhook_event e WHERE ${connectionTestEvent}) AS heard,
    EXISTS(SELECT 1 FROM channel_relationship WHERE channel_id=t.channel_id AND user_key=t.user_key AND following=false) AS blocked
    FROM tester t WHERE t.id=$1`,[tester.id])
  if (!e.heard || e.blocked || !c.checks.token_verified || !c.checks.webhook_verified ||
    (c.module_channel_id && !channelTestReady(c))) {
    throw new Fault(409,'TEST_NOT_READY','疎通確認後、認証したテスト利用者から公式アカウントへメッセージを送ってください。')
  }
  const id = newId()
  await db.query(`INSERT INTO test_send
    (id,tenant_id,store_id,channel_id,tester_id,actor_id,operation_key,generation) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id,c.tenant_id,c.store_id,c.id,testerId,actor.id,key,c.generation])
  await audit(db,c.tenant_id,c.store_id,actor.id,'line.test_queue',id)
  return { id, status: 'queued' }
}
