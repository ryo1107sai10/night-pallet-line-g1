import { previousCode } from './helpers/totp.mjs'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID, createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import EmbeddedPostgres from 'embedded-postgres'
import { Secret, TOTP } from 'otpauth'
import { createApp } from '../dist/app.js'
import { platformApi } from '../public/platform-api.mjs'
import { assertAppRole, automationForScopedStore, automationForRoute, digest, poolFor, scope, tx } from '../dist/core.js'
import { bootstrap, inviteSupervisor, limitAgencyOperations, migrate } from '../dist/setup.js'
import { LineAPI } from '../dist/line.js'

// 登録フロー再設計（設計書 §12）の結合試験。
// 北村さんのウィザード一括作成と進捗一覧、CLI --master の画面化、
// エール側セットアップウィザードのステップ確定・再確定・完了条件を検証する。

const origin = 'https://example.test'
const cfg = { origin, master: randomBytes(32), external: true, automation: true }
const bot = 'U' + '1'.repeat(32)
const messaging = '1234567890'
const pass = 'Only used in local tests!'
let pg, owner, pool, server, dir, base
let platform, agencyAdmin, master, manager
let created, storeId

const code = (key, steps = 0) => new TOTP({ secret: Secret.fromBase32(key) })
  .generate({ timestamp: Date.now() + 30000 * steps })
const send = (url, options = {}) => fetch(base + url, { redirect: 'error', ...options })
const idempotency = () => ({ 'Idempotency-Key': randomUUID() })

async function request(path, { method = 'GET', data, cookie, headers = {} } = {}) {
  const response = await send('/api/v1' + path, { method,
    headers: { Origin: origin, ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: data === undefined ? undefined : JSON.stringify(data) })
  const setCookie = response.headers.get('set-cookie')
  return { status: response.status, data: await response.json(), cookie: setCookie?.split(';')[0], setCookie }
}
function expect(result, status) {
  assert.equal(result.status, status, JSON.stringify(result.data))
  return result.data
}
const post = (path, cookie, data, headers) => request(path, { method: 'POST', cookie, data, headers })
const patch = (path, cookie, data) => request(path, { method: 'PATCH', cookie, data })

async function activate(invite, email, tenant, loginPath = '/auth/login') {
  expect(await post('/auth/activate', null,
    { invite: invite.invite_code, password: pass, code: await previousCode(invite.setup_key) }), 200)
  const auth = await post(loginPath, null, { tenant, email, password: pass, code: code(invite.setup_key) })
  expect(auth, 200)
  assert.ok(auth.cookie)
  return auth.cookie
}

const featureBody = (revision, overrides = {}) => ({ revision,
  tags_enabled: true, visits_enabled: true, interviews_enabled: true, google_calendar_enabled: true,
  forms_enabled: false, recruitment_enabled: true, sources_enabled: false, campaigns_enabled: false,
  rich_menus_enabled: false, reminders_enabled: true, waitlist_enabled: false, inbox_enabled: true,
  interviewers_enabled: false, google_write_enabled: false, guest_interviews_enabled: false,
  token_interviews_enabled: true, token_customers_enabled: false, ...overrides })

before(async () => {
  const probe = createServer().listen(0, '127.0.0.1')
  await new Promise(resolve => probe.once('listening', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  dir = await mkdtemp(join(tmpdir(), 'night-registration-'))
  pg = new EmbeddedPostgres({ databaseDir: join(dir, 'db'), user: 'night_owner', password: 'owner-test',
    port, persistent: true, authMethod: 'scram-sha-256', initdbFlags: ['--locale=C', '--encoding=UTF8'],
    postgresFlags: ['-h', '127.0.0.1', '-c', 'unix_socket_directories='], onLog: () => {} })
  await pg.initialise()
  await pg.start()
  owner = poolFor(`postgresql://night_owner:owner-test@127.0.0.1:${port}/postgres`)
  await owner.query("CREATE ROLE night_app LOGIN NOBYPASSRLS PASSWORD 'app-test'")
  pool = poolFor(`postgresql://night_app:app-test@127.0.0.1:${port}/postgres`)
  await migrate(owner, 'night_app')
  await migrate(owner, 'night_app')
  await assertAppRole(pool)
  const fetchLine = async url => {
    const address = new URL(url)
    if (address.pathname === '/v2/oauth/verify') return Response.json({ client_id: messaging })
    if (address.pathname === '/v2/bot/info') return Response.json({ userId: bot })
    throw new Error('Unexpected path ' + address.pathname)
  }
  server = createApp(pool, cfg, new LineAPI(fetchLine)).listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  base = 'http://127.0.0.1:' + server.address().port

  const agencyInvite = await bootstrap(owner, cfg, { slug: 'alpha', name: 'エール', email: 'chief@example.test' })
  agencyAdmin = await activate(agencyInvite, 'chief@example.test', 'alpha')
  const supervisorInvite = await inviteSupervisor(owner, cfg,
    { slug: 'lilu', name: 'リルコーポレーション', displayName: '北村さん', email: 'kitamura@example.test', agency: 'alpha' })
  expect(await post('/auth/activate', null,
    { invite: supervisorInvite.invite_code, password: pass, code: await previousCode(supervisorInvite.setup_key) }), 200)
  const login = await post('/auth/platform/login', null,
    { tenant: 'lilu', email: 'kitamura@example.test', password: pass, code: code(supervisorInvite.setup_key) })
  expect(login, 200)
  platform = login.cookie
  assert.match(platform, /^night_platform=/)
})

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve))
  await Promise.allSettled([pool?.end(), owner?.end()])
  if (pg) await pg.stop()
  if (dir) await rm(dir, { recursive: true, force: true })
})

test('北村さんのウィザードで法人・店舗・招待が一括作成され、テンプレートが適用される', async () => {
  const input = { legal_name: '新規法人', store_name: '一号店', email: 'ops@example.test' }
  expect(await post('/platform/registrations', agencyAdmin, input, idempotency()), 401)
  expect(await post('/platform/registrations', null, input, idempotency()), 401)
  const key = idempotency()
  created = expect(await post('/platform/registrations', platform, input, key), 201)
  assert.match(created.tenant.slug, /^corp-[0-9a-f]{16}$/)
  assert.equal(created.store.name, '一号店')
  assert.ok(created.invite.invite_code && created.invite.setup_key && created.invite.expires_at)
  assert.equal(created.urls.master, origin + '/master/')
  const replay = expect(await post('/platform/registrations', platform, input, key), 201)
  assert.equal(replay.tenant.id, created.tenant.id)
  storeId = created.store.id

  await tx(owner, async db => {
    await scope(db, created.tenant.id, undefined, true)
    const { rows: [store] } = await db.query(`SELECT name,address,timezone,to_char(cutoff,'HH24:MI') AS cutoff,
      interview_open_minute,interview_close_minute,tags_enabled,visits_enabled,interviews_enabled,
      google_calendar_enabled,forms_enabled,token_interviews_enabled FROM store WHERE id=$1`, [storeId])
    assert.equal(store.name, '一号店')
    assert.equal(store.address, '未設定')
    assert.equal(store.timezone, 'Asia/Tokyo')
    assert.equal(store.cutoff, '06:00')
    assert.equal(store.interview_open_minute, 1080)
    assert.equal(store.interview_close_minute, 1440)
    assert.deepEqual([store.tags_enabled, store.visits_enabled, store.interviews_enabled,
      store.google_calendar_enabled], [true, true, true, true])
    assert.equal(store.forms_enabled, false)
    assert.equal(store.token_interviews_enabled, false)
    const { rows: [binding] } = await db.query(
      'SELECT staff_id FROM tenant_master WHERE tenant_id=$1', [created.tenant.id])
    assert.equal(binding.staff_id, created.invite.id)
    const { rows: [registration] } = await db.query(
      'SELECT store_id FROM platform_registration WHERE tenant_id=$1', [created.tenant.id])
    assert.equal(registration.store_id, storeId)
  })

  expect(await request('/platform/registrations/progress', { cookie: agencyAdmin }), 401)
  const progress = expect(await request('/platform/registrations/progress', { cookie: platform }), 200)
  assert.equal(progress.length, 2)
  const entry = progress.find(item => item.tenant.id === created.tenant.id)
  assert.equal(entry.stage, 'master_pending')
  assert.equal(entry.master.email, 'ops@example.test')
  assert.equal(entry.master.activated, false)
  assert.equal(entry.stores[0].line_stage, 'unknown')
  assert.equal(entry.stores[0].setup.confirmed, 0)
  assert.ok(progress.some(item => item.tenant.slug === 'alpha'))
})

test('エール担当者が有効化すると進捗が進み、マスターとして操作できる', async () => {
  master = await activate(created.invite, 'ops@example.test', created.tenant.slug)
  const session = expect(await request('/session', { cookie: master }), 200)
  assert.equal(session.tenant.legal_name, '新規法人')
  assert.deepEqual(session.stores.map(store => store.id), [storeId])
  const progress = expect(await request('/platform/registrations/progress', { cookie: platform }), 200)
  const entry = progress.find(item => item.tenant.id === created.tenant.id)
  assert.equal(entry.master.activated, true)
  assert.equal(entry.stage, 'registered')
})

test('マスター指定の画面化は、対象法人の有効な管理者だけを指定できる', async () => {
  const path = '/platform/registrations/' + created.tenant.id + '/master'
  expect(await post(path, master, { address: 'ops@example.test' }), 401)
  expect(await post(path, platform, { address: 'nobody@example.test' }), 404)
  const same = expect(await post(path, platform, { address: 'ops@example.test' }), 200)
  assert.equal(same.designated, true)
  assert.equal(same.changed, false)
  await bootstrap(owner, cfg, { slug: 'gamma', name: '丙法人', email: 'chief@example.test' })
  const { rows: [gamma] } = await owner.query('SELECT id FROM tenant WHERE slug=$1', ['gamma'])
  expect(await post('/platform/registrations/' + gamma.id + '/master', platform,
    { address: 'chief@example.test' }), 404)
})

test('監督者は登録した法人を開いてマスターを管理でき、未登録法人と代理店には権限を広げない', async t => {
  const tenants = expect(await request('/platform/tenants', { cookie: platform }), 200)
  assert.equal(tenants.length, 2)
  assert.ok(tenants.some(item => item.id === created.tenant.id && item.stores === 1))
  // Use the actual browser helper against the local server, not a test helper
  // that always supplies the JSON header. This catches the original 415 bug.
  const asset = await send('/static/platform-api.mjs')
  assert.equal(asset.status, 200)
  assert.match(asset.headers.get('content-type'), /javascript/)
  const rawFetch = globalThis.fetch
  const browserFetch = t.mock.method(globalThis, 'fetch', (url, options) => {
    const headers=new Headers(options.headers);headers.set('Origin',origin);headers.set('Cookie',platform)
    return rawFetch(base+url,{...options,headers})
  })
  let entry
  try { entry = await platformApi('/tenants/' + created.tenant.id + '/enter', 'POST') }
  finally { browserFetch.mock.restore() }
  assert.equal(entry.url, '/platform/tenants/' + created.tenant.id + '/master/')
  const workspace = '/platform/tenants/' + created.tenant.id + '/api/v1'
  const call = async (path, cookie, data) => {
    const result = await send(workspace + path, { method: data ? 'POST' : 'GET',
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json', ...idempotency() },
      body: data ? JSON.stringify(data) : undefined })
    return { status: result.status, data: await result.json() }
  }
  assert.deepEqual(expect(await call('/session', platform), 200).stores.map(item => item.id), [storeId])
  assert.equal(expect(await call('/agency-master', platform), 200).current_email, 'ops@example.test')
  const invite = expect(await call('/agency-master/invite', platform, { address: 'successor@example.test' }), 201)
  assert.equal(expect(await call('/agency-master', platform), 200).pending_id, invite.id)
  expect(await call('/session', agencyAdmin), 401)
  const { rows: [gamma] } = await owner.query('SELECT id FROM tenant WHERE slug=$1', ['gamma'])
  expect(await post('/platform/tenants/' + gamma.id + '/enter', platform, {}), 404)
  assert.ok(!tenants.some(item => item.id === gamma.id))
})

test('エール側セットアップはステップ確定制で、設定を変えると再確定が要る', async () => {
  const base = '/stores/' + storeId
  const setup = () => request(base + '/setup', { cookie: master })
  let state = expect(await setup(), 200)
  assert.deepEqual(state.steps, { profile: false, features: false, hours: false, line: false })
  assert.equal(state.profile.complete, false)
  assert.deepEqual([state.hours.start, state.hours.end], [1080, 1440])
  assert.equal(state.revision, 1)
  assert.equal(state.completed_at, null)

  // 店舗情報が未設定のままでは確定できない
  expect(await post(base + '/setup/confirm', master,
    { step: 'profile', revision: 1 }), 409)
  const updated = expect(await patch(base, master,
    { name: '一号店', address: '東京都新宿区', business_type: '接客飲食', responsible: '店長',
      timezone: 'Asia/Tokyo', cutoff: '06:00', revision: 1 }), 200)
  expect(await post(base + '/setup/confirm', master,
    { step: 'profile', revision: 1 }), 200)
  state = expect(await setup(), 200)
  assert.equal(state.steps.profile, true)
  assert.equal(state.revision, 2)

  // 機能を選んで確定する
  const features = expect(await patch(base + '/features', master, featureBody(updated.revision)), 200)
  expect(await post(base + '/setup/confirm', master,
    { step: 'features', revision: 2 }), 200)
  state = expect(await setup(), 200)
  assert.equal(state.steps.features, true)
  assert.equal(state.features.token_interviews_enabled, true)

  // 機能を変えると確定が外れ、再確定が要る
  expect(await patch(base + '/features', master,
    featureBody(features.revision, { token_interviews_enabled: false })), 200)
  state = expect(await setup(), 200)
  assert.equal(state.steps.features, false)
  expect(await post(base + '/setup/confirm', master,
    { step: 'features', revision: state.revision }), 200)
  state = expect(await setup(), 200)
  assert.equal(state.steps.features, true)
  // 関係ないステップ（店舗情報）の確定は、機能を変えても外れない
  assert.equal(state.steps.profile, true)

  // 面談の受付時間を決めて確定する
  expect(await patch(base + '/interviews/hours', master,
    { start: 1140, end: 1380, revision: 1 }), 200)
  state = expect(await setup(), 200)
  expect(await post(base + '/setup/confirm', master,
    { step: 'hours', revision: state.revision }), 200)
  state = expect(await setup(), 200)
  assert.equal(state.steps.hours, true)
  assert.deepEqual([state.hours.start, state.hours.end], [1140, 1380])

  // LINE未接続の間は完了できない
  const incomplete = await post(base + '/setup/complete', master, { revision: state.revision })
  expect(incomplete, 409)
  assert.equal(incomplete.data.code, 'SETUP_INCOMPLETE')
})

test('LINE接続が確認できるとセットアップを完了でき、再編集もできる', async () => {
  const base = '/stores/' + storeId
  const connection = expect(await post(base + '/connections', master, {
    label: '採用LINE', purpose: 'recruitment', owner_name: '新規法人', provider_id: 'provider-1',
    messaging_id: messaging, account_type: 'verified', management_authority: '管理権限を確認済み',
    token_type: 'console', access_token: 'test-channel-token', channel_secret: 'a'.repeat(32),
  }, idempotency()), 201)
  let state = expect(await request(base + '/setup', { cookie: master }), 200)
  assert.equal(state.line.connections.length, 1)
  assert.equal(state.line.connections[0].status, 'pending')
  assert.equal(state.steps.line, false)
  expect(await post(base + '/setup/complete', master, { revision: state.revision }), 409)

  // 検収済みの状態をDBで再現する（自動判定の証跡＋手動確認項目）
  await tx(owner, async db => {
    await scope(db, created.tenant.id, storeId)
    const { rows: [channel] } = await db.query('SELECT generation FROM channel WHERE id=$1', [connection.id])
    await db.query(`UPDATE channel SET checks=checks || $2::jsonb WHERE id=$1`, [connection.id, JSON.stringify({
      ownership_verified: true, provider_verified: true, redelivery_enabled: true, auto_reply_checked: true,
      non_developer: true, token_verified: true, webhook_verified: true, delivery_confirmed: true })])
    const testerId = randomUUID()
    await db.query(`INSERT INTO tester(id,tenant_id,store_id,channel_id,generation,purpose,code_hash,
      expires_at,verified_at,user_key) VALUES($1,$2,$3,$4,$5,'recruitment',$6,now()+interval '2 hours',now(),$7)`,
      [testerId, created.tenant.id, storeId, connection.id, channel.generation,
        digest('registration-test-code'), 'test-user-key'])
    await db.query(`INSERT INTO webhook_event(tenant_id,store_id,channel_id,event_id,generation,
      occurred_at,received_at,kind,purpose,user_key) VALUES($1,$2,$3,'evt-registration',$4,now(),now(),
      'follow','recruitment','test-user-key')`,
      [created.tenant.id, storeId, connection.id, channel.generation])
    const { rows: [me] } = await db.query('SELECT id FROM staff WHERE tenant_id=$1 AND email=$2',
      [created.tenant.id, 'ops@example.test'])
    await db.query(`INSERT INTO test_send(id,tenant_id,store_id,channel_id,tester_id,actor_id,
      operation_key,generation,status) VALUES($1,$2,$3,$4,$5,$6,'registration-test',$7,'accepted')`,
      [randomUUID(), created.tenant.id, storeId, connection.id, testerId, me.id, channel.generation])
  })

  state = expect(await request(base + '/setup', { cookie: master }), 200)
  assert.equal(state.line.connections[0].status, 'connected')
  assert.deepEqual(Object.values(state.line.connections[0].auto), [true, true, true, true, true])
  assert.equal(state.steps.line, true)
  expect(await post(base + '/setup/complete', master, { revision: state.revision }), 200)
  state = expect(await request(base + '/setup', { cookie: master }), 200)
  assert.ok(state.completed_at)
  const progress = expect(await request('/platform/registrations/progress', { cookie: platform }), 200)
  const entry = progress.find(item => item.tenant.id === created.tenant.id)
  assert.equal(entry.stores[0].setup.completed, true)
  assert.equal(entry.stores[0].setup.confirmed, 4)
  assert.equal(entry.stage, 'verified')

  expect(await post(base + '/setup/reopen', master, { revision: state.revision }), 200)
  state = expect(await request(base + '/setup', { cookie: master }), 200)
  assert.equal(state.completed_at, null)
})

test('管理者以外はセットアップを確定できず、他法人の店舗は見えない', async () => {
  const base = '/stores/' + storeId
  const invite = expect(await post('/staff/invites', master,
    { email: 'manager@example.test', role: 'manager', stores: [storeId] }, idempotency()), 201)
  manager = await activate(invite, 'manager@example.test', created.tenant.slug)
  const state = expect(await request(base + '/setup', { cookie: manager }), 200)
  expect(await post(base + '/setup/confirm', manager,
    { step: 'profile', revision: state.revision }), 403)
  expect(await post(base + '/setup/complete', manager, { revision: state.revision }), 403)
  // 管理会社（agency）アカウントは、既存のアクセス制限どおりワークスペース外の店舗では拒否される
  expect(await request(base + '/setup', { cookie: agencyAdmin }), 403)
  expect(await post('/platform/registrations', master,
    { legal_name: '不正法人', store_name: '不正店', email: 'x@example.test' }, idempotency()), 401)
})

test('登録済み法人に管理会社の運用範囲を適用すると既存セッションも制限される',async()=>{
  await limitAgencyOperations(owner,created.tenant.slug)
  assert.equal(expect(await request('/session',{cookie:master}),200).actor.agency,true)
  assert.equal(expect(await request('/session',{cookie:manager}),200).actor.agency,true)
  const root='/stores/'+storeId
  expect(await request(root+'/setup',{cookie:master}),403)
  expect(await request(root+'/line-module',{cookie:master}),403)
  expect(await request(root+'/workflows/customer/inbox',{cookie:manager}),403)
  expect(await request(root+'/intake',{cookie:manager}),200)
  expect(await request(root+'/interviews',{cookie:manager}),200)
  expect(await request(root+'/scenarios',{cookie:manager}),200)
  expect(await request('/agency-master',{cookie:manager}),403)
  expect(await request('/agency-master',{cookie:master}),200)
  const supervisorRoute='/platform/tenants/'+created.tenant.id+'/api/v1'+root+'/setup'
  assert.equal((await send(supervisorRoute,{headers:{Cookie:platform}})).status,200)
})

test('エールは担当店舗の採用応募フォームを管理できるが、他法人・顧客フォーム・LINE連携は管理できない',async()=>{
  const root='/stores/'+storeId+'/workflows/recruitment'
  expect(await request(root+'/forms',{cookie:manager}),409)
  await tx(owner,async db=>{
    await scope(db,created.tenant.id,storeId)
    await db.query('UPDATE store SET forms_enabled=true WHERE id=$1',[storeId])
  })
  const current=expect(await request(root+'/forms',{cookie:manager}),200)
  assert.equal(current.channels.length,1)
  const draft={channel:current.channels[0].id,revision:0,title:'採用応募フォーム',description:'検証',published:false,
    fields:[{key:'name',label:'氏名',kind:'text',required:true,options:[],applicant_name:true}]}
  const save=(cookie,input,path=root+'/forms')=>request(path,{method:'PUT',cookie,headers:idempotency(),data:input})
  const registered=expect(await save(manager,draft),200)
  const published=expect(await save(master,{...draft,id:registered.id,revision:registered.revision,published:true}),200)
  assert.ok(published.revision>registered.revision)
  assert.equal(expect(await request(root+'/forms',{cookie:manager}),200).forms[0].published,true)
  expect(await request(root+'/responses',{cookie:manager}),200)
  expect(await request(root+'/forms',{cookie:agencyAdmin}),404)
  expect(await save(agencyAdmin,draft),404)
  const customer=root.replace('/recruitment','/customer')+'/forms'
  expect(await request(customer,{cookie:master}),403)
  expect(await save(manager,draft,customer),403)
  expect(await request('/stores/'+storeId+'/line-module',{cookie:manager}),403)
  expect(await request('/platform/tours',{cookie:manager}),401)
})

test('採用タグの設定はエールの担当店舗に限定され、他法人・顧客・監督者専用機能に広がらない',async()=>{
  await tx(owner,async db=>{await scope(db,created.tenant.id,storeId);await db.query('UPDATE store SET recruitment_enabled=true WHERE id=$1',[storeId])})
  const base='/stores/'+storeId+'/workflows/recruitment/tags'
  const data=expect(await request(base,{cookie:manager}),200);assert.ok(data.enabled);assert.ok(data.definitions.length>10)
  const saved=expect(await request(base+'/definitions',{method:'PUT',cookie:manager,data:{revision:0,label:'店舗限定タグ',category:'対応',add_events:[],remove_events:[],active:true}}),200)
  assert.ok(expect(await request(base+'/catalog',{cookie:master}),200).definitions.some(t=>t.tag_key===saved.tag_key))
  expect(await request(base,{cookie:agencyAdmin}),404)
  expect(await request(base.replace('/recruitment','/customer'),{cookie:manager}),403)
  expect(await request('/stores/'+storeId+'/recruitment',{cookie:manager}),200)
  expect(await request('/stores/'+storeId+'/line-module',{cookie:manager}),403)
})

test('監督画面で代理店を店舗ゼロから作り、招待・代理店切替・店舗別の権限分離を完結できる', async () => {
  const page=await send('/platform/',{headers:{Cookie:platform}})
  assert.equal(page.status,200)
  assert.match(await page.text(),/代理店・法人IDの切り替え/)
  const input = {legal_name:'代理店A',slug:'NEW-AGENCY-A',email:'a-master@example.test',password_only:true}
  const path='/platform/agencies', key=idempotency()
  expect(await post(path,null,input,key),401)
  expect(await post(path,agencyAdmin,input,key),401)
  const a=expect(await post(path,platform,input,key),201)
  assert.equal(a.tenant.slug,'new-agency-a')
  assert.equal(a.store,null)
  assert.equal(a.invitation.requires_approval,false)
  assert.ok(!a.invitation.setup_key && !a.invitation.invite_code)
  assert.deepEqual(expect(await post(path,platform,input,key),201),a)
  expect(await post(path,platform,{...input,email:'duplicate@example.test'},idempotency()),409)
  const b=expect(await post(path,platform,{legal_name:'代理店B',email:'b-master@example.test',store_name:'B店'},idempotency()),201)
  assert.match(b.tenant.slug,/^corp-[a-f0-9]{16}$/)
  const teamPath=t=>path+'/'+t.tenant.id+'/team'
  const invitePath=t=>path+'/'+t.tenant.id+'/invite'
  const approvePath=t=>path+'/'+t.tenant.id+'/approve'
  const team=async t=>expect(await request(teamPath(t),{cookie:platform}),200)
  const enroll=async i=>expect(await post('/auth/master/enrollment',null,{invite:i.url.split('#')[1]}),200)
  const activatePassword=async i=>expect(await post('/auth/activate',null,{invite:i.url.split('#')[1],password:pass}),200)
  const loginPassword=(t,email)=>post('/auth/master/login',null,{tenant:t.tenant.slug,email,password:pass})
  const tenants=expect(await request('/platform/tenants',{cookie:platform}),200)
  assert.ok(tenants.some(x=>x.id===a.tenant.id&&x.agency&&x.stores===0))
  assert.ok(tenants.some(x=>x.id===b.tenant.id&&x.agency&&x.stores===1))
  assert.equal((await team(a)).stores.length,0)
  assert.equal((await team(b)).stores[0].id,b.store.id)
  expect(await request(teamPath(a),{cookie:agencyAdmin}),401)
  const progress=expect(await request('/platform/registrations/progress',{cookie:platform}),200)
  assert.equal(progress.find(x=>x.tenant.id===a.tenant.id).stores.length,0)
  const fresh=expect(await post(invitePath(a),platform,{email:input.email,role:'master'},idempotency()),201)
  assert.notEqual(fresh.url,a.invitation.url)
  expect(await post('/auth/master/enrollment',null,{invite:a.invitation.url.split('#')[1]}),400)
  const ai=await enroll(fresh)
  assert.equal(ai.company_name,'代理店A')
  assert.equal(ai.login_id,a.tenant.slug)
  assert.equal(ai.mfa_required,false)
  assert.equal(ai.requires_approval,false)
  assert.equal(ai.login_path,'/master/')
  await activatePassword(fresh)
  const al=await loginPassword(a,input.email)
  expect(al,200)
  const as=expect(await request('/session',{cookie:al.cookie}),200)
  assert.equal(as.tenant.legal_name,'代理店A')
  assert.equal(as.actor.agency,true)
  assert.deepEqual(as.stores,[])
  expect(await request(teamPath(b),{cookie:al.cookie}),401)
  const storeData=name=>({name,address:'東京都',business_type:'接客飲食',responsible:'店長',timezone:'Asia/Tokyo',cutoff:'06:00'})
  const a1=expect(await post('/stores',al.cookie,storeData('A一号店'),idempotency()),201)
  const a2=expect(await post('/stores',al.cookie,storeData('A二号店'),idempotency()),201)
  const workspace=async t=>{
    expect(await post('/platform/tenants/'+t.tenant.id+'/enter',platform,{}),200)
    const response=await send('/platform/tenants/'+t.tenant.id+'/api/v1/session',{headers:{Cookie:platform,Origin:origin}})
    return expect({status:response.status,data:await response.json()},200)
  }
  assert.deepEqual((await workspace(a)).stores.map(s=>s.id).sort(),[a1.id,a2.id].sort())
  assert.deepEqual((await workspace(b)).stores.map(s=>s.id),[b.store.id])
  assert.equal((await team(a)).master_count,1)
  const additional=expect(await post(invitePath(a),platform,{email:'a-second@example.test',role:'master'},idempotency()),201)
  assert.equal(additional.requires_approval,true)
  assert.equal((await enroll(additional)).requires_approval,true)
  await activatePassword(additional)
  expect(await loginPassword(a,'a-second@example.test'),401)
  expect(await post(approvePath(b),platform,{target:additional.id}),409)
  expect(await post(approvePath(a),platform,{target:additional.id}),200)
  const second=await loginPassword(a,'a-second@example.test')
  expect(second,200)
  assert.equal((await team(a)).master_count,2)
  assert.equal((await team(b)).master_count,1)
  assert.equal(expect(await request('/session',{cookie:second.cookie}),200).stores.length,2)
  expect(await request('/session',{cookie:al.cookie}),200)
  const managerInput={email:'a-staff@example.test',role:'manager',stores:[b.store.id]}
  expect(await post(invitePath(a),platform,managerInput,idempotency()),404)
  const staff=expect(await post(invitePath(a),platform,{...managerInput,stores:[a1.id]},idempotency()),201)
  const si=await enroll(staff)
  assert.equal(si.mfa_required,true)
  assert.equal(si.login_path,'/staff/')
  assert.equal(si.requires_approval,false)
  const staffCookie=await activate({invite_code:staff.url.split('#')[1],setup_key:si.setup_key},managerInput.email,a.tenant.slug)
  assert.deepEqual(expect(await request('/session',{cookie:staffCookie}),200).stores.map(s=>s.id),[a1.id])
  expect(await request('/stores/'+a2.id+'/interviews',{cookie:staffCookie}),404)
  expect(await request('/stores/'+b.store.id+'/interviews',{cookie:al.cookie}),404)
  const bi=await enroll(b.invitation)
  assert.equal(bi.mfa_required,true)
  const bl=await activate({invite_code:b.invitation.url.split('#')[1],setup_key:bi.setup_key},'b-master@example.test',b.tenant.slug,'/auth/master/login')
  assert.deepEqual(expect(await request('/session',{cookie:bl}),200).stores.map(s=>s.id),[b.store.id])
  assert.equal((await team(b)).members.length,1)
  const restricted={...cfg,automationStores:[storeId]}
  assert.equal(await automationForRoute(pool,restricted,a1.id,a.tenant.id),true)
  assert.equal(await automationForRoute(pool,restricted,storeId,created.tenant.id),true)
  assert.equal(await automationForRoute(pool,{...restricted,automationStores:[randomUUID()]},storeId,created.tenant.id),false)
  assert.equal(await automationForRoute(pool,restricted,b.store.id,b.tenant.id),true)
  assert.equal(await automationForRoute(pool,{...restricted,automation:false},a1.id,a.tenant.id),false)
  assert.equal(await automationForRoute(pool,restricted,b.store.id,a.tenant.id),false)
  await tx(pool,async db=>{
    await scope(db,a.tenant.id,a1.id)
    assert.equal(await automationForScopedStore(db,restricted,a1.id),true)
    assert.equal(await automationForScopedStore(db,restricted,b.store.id),false)
  })
})

test('本番Google認証向けの公開サービス案内とプライバシーポリシーはログイン不要で閲覧できる',async()=>{
  const about=await send('/about/')
  assert.equal(about.status,200)
  assert.match(await about.text(),/href="\/privacy\/"[\s\S]*Google/)
  const privacy=await send('/privacy/')
  assert.equal(privacy.status,200)
  assert.match(privacy.headers.get('content-type'),/text\/html/)
  const body=await privacy.text()
  assert.match(body,/Google API Services User Data Policy/)
  assert.match(body,/Limited Use/)
  assert.match(body,/サードパーティとの接続/)
  assert.doesNotMatch(body,/refresh_box|client_secret|access_token=/)
})

test('ブラウザー診断は認証済みの管理画面のみ、固定分類だけを受け付ける',async()=>{
  const data={screen:'platform',kind:'javascript'}
  const path='/platform/diagnostics/ui'
  expect(await post(path,null,data),401)
  expect(await post(path,agencyAdmin,data),401)
  expect(await post(path,platform,{...data,raw_message:'not allowed'}),400)
  expect(await post(path,platform,data),200)
  expect(await post('/diagnostics/ui',agencyAdmin,{screen:'master',kind:'unhandled_promise'}),200)
  expect(await post('/diagnostics/ui',null,{screen:'master',kind:'javascript'}),401)
})

test('監督者専用LINE初期化：店舗・予約・履歴を残し旧受付を停止して再登録できる',async()=>{
  const root='/stores/'+storeId
  const [original]=expect(await request(root+'/connections',{cookie:master}),200)
  const payload={revision:original.revision,reason:'ローカル検証',confirmation:'連携解除'}
  const reset=root+'/connections/'+original.id+'/reset'
  const prefix='/platform/tenants/'+created.tenant.id
  expect(await post(prefix+'/enter',platform,{}),200)
  const supervisor=async(path,data)=>{
    const response=await send(prefix+'/api/v1'+path,{method:data?'POST':'GET',
      headers:{Cookie:platform,Origin:origin,'Content-Type':'application/json'},
      body:data?JSON.stringify(data):undefined})
    return {status:response.status,data:await response.json()}
  }
  const slot=randomUUID(),booking=randomUUID(),queued=randomUUID(),link=randomUUID()
  await tx(owner,async db=>{
    await scope(db,created.tenant.id,storeId)
    await db.query(`INSERT INTO interview_slot(id,tenant_id,store_id,channel_id,starts_at,ends_at,method,instructions,published)
      VALUES($1,$2,$3,$4,now()+interval '1 day',now()+interval '1 day 30 minutes','onsite','検証用',true)`,
      [slot,created.tenant.id,storeId,original.id])
    await db.query(`INSERT INTO interview_booking(id,tenant_id,store_id,channel_id,applicant_key,slot_id,applicant_name,status)
      VALUES($1,$2,$3,$4,'local-applicant',$5,'確認 太郎','confirmed')`,
      [booking,created.tenant.id,storeId,original.id,slot])
    await db.query(`INSERT INTO test_send(id,tenant_id,store_id,channel_id,tester_id,actor_id,operation_key,generation,status)
      SELECT $1,tenant_id,store_id,channel_id,tester_id,actor_id,'reset-queued',generation,'queued'
      FROM test_send WHERE channel_id=$2 ORDER BY created_at LIMIT 1`,[queued,original.id])
    await db.query(`INSERT INTO interview_link_token(id,token_hash,tenant_id,store_id,channel_id,generation,user_key,applicant_key,expires_at)
      VALUES($1,'reset-local-link',$2,$3,$4,$5,'local-user','local-applicant',now()+interval '1 day')`,
      [link,created.tenant.id,storeId,original.id,original.generation])
  })
  expect(await post(reset,master,payload),403)
  expect(await request(root+'/connections/disconnected',{cookie:master}),403)
  expect(await supervisor(reset,{...payload,confirmation:'未確認'}),400)
  expect(await supervisor(reset,{...payload,revision:payload.revision+1}),409)
  assert.equal(expect(await supervisor(root+'/connections'),200).length,1)
  const result=expect(await supervisor(reset,payload),200)
  assert.equal(result.disconnected,true)
  assert.ok(result.cancelled>=1)
  assert.equal((await owner.query('SELECT status FROM night.test_send WHERE id=$1',[queued])).rows[0].status,'cancelled')
  assert.ok((await owner.query('SELECT revoked_at FROM night.interview_link_token WHERE id=$1',[link])).rows[0].revoked_at)
  assert.equal(expect(await supervisor(root+'/connections'),200).length,0)
  assert.equal(expect(await supervisor(root+'/connections/disconnected'),200)[0].id,original.id)
  const archived=await owner.query(`SELECT c.stopped,c.credentials,c.checks,c.disconnected_at,r.disconnected_at AS route_disconnected
    FROM night.channel c JOIN night.channel_route r ON r.id=c.id WHERE c.id=$1`,[original.id])
  assert.equal(archived.rows[0].stopped,true)
  assert.equal(archived.rows[0].credentials,null)
  assert.deepEqual(archived.rows[0].checks,{})
  assert.ok(archived.rows[0].disconnected_at&&archived.rows[0].route_disconnected)
  const history=await owner.query(`SELECT b.status,f.published,b.applicant_name FROM night.interview_booking b
    JOIN night.interview_slot f ON f.id=b.slot_id WHERE b.id=$1`,[booking])
  assert.deepEqual(history.rows[0],{status:'confirmed',published:false,applicant_name:'確認 太郎'})
  const overview=expect(await request(root+'/interviews',{cookie:master}),200)
  assert.ok(overview.slots.some(s=>s.booking_id===booking))
  assert.equal(overview.channels.length,0)
  expect(await supervisor(reset,payload),404)
  expect(await request('/interview-link/'+original.id+'/reissue-info'),404)
  expect(await post('/guest-interview/'+original.id+'/session',null,{}),404)
  const webhook=JSON.stringify({destination:bot,events:[]})
  const old=await send('/api/v1/webhooks/line/'+original.id,{method:'POST',
    headers:{'Content-Type':'application/json','X-Line-Signature':createHmac('sha256','a'.repeat(32)).update(webhook).digest('base64')},body:webhook})
  assert.equal(old.status,404)
  const originRoute=await owner.query('SELECT id FROM night.channel_route WHERE id=$1 AND disconnected_at IS NULL',[original.id])
  assert.equal(originRoute.rowCount,0)
  const audit=await owner.query("SELECT operation FROM night.audit WHERE object_id=$1 AND operation='line.disconnect_reset'",[original.id])
  assert.equal(audit.rowCount,1)
  // New registration of the same LINE creates a clean, unverified connection.
  const fresh=expect(await post(root+'/connections',master,{
    label:'採用LINE 再接続',purpose:'recruitment',owner_name:'新規法人',
    messaging_id:messaging,account_type:'verified',management_authority:'管理権限を確認済み',
    token_type:'console',access_token:'test-channel-token',channel_secret:'a'.repeat(32)
  },idempotency()),201)
  assert.notEqual(fresh.id,original.id)
  const connections=expect(await supervisor(root+'/connections'),200)
  assert.equal(connections.length,1)
  assert.equal(connections[0].status,'pending')
  assert.equal(connections[0].id,fresh.id)
  assert.equal(connections[0].provider_id,null)
  assert.equal(expect(await request(root+'/connections/'+fresh.id+'/tests',{cookie:master}),200).length,0)
})

test('本番ヘルスチェックは必要なDB更新が未適用なら失敗する',async()=>{
  const latest='061_business_interview_hours'
  const healthy=await send('/api/health')
  assert.equal(healthy.status,200)
  await owner.query('DELETE FROM night.schema_migration WHERE version=$1',[latest])
  try{
    assert.equal((await send('/api/health')).status,503)
    await assert.rejects(assertAppRole(pool),/schema is not ready/)
  }finally{await owner.query('INSERT INTO night.schema_migration VALUES($1)',[latest])}
  assert.equal((await send('/api/health')).status,200)
})
