import { previousCode } from './helpers/totp.mjs'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import EmbeddedPostgres from 'embedded-postgres'
import { Secret, TOTP } from 'otpauth'
import { createApp } from '../dist/app.js'
import { assertAppRole, poolFor } from '../dist/core.js'
import { bootstrap, inviteSupervisor, migrate, renameAgencyLoginId, enableAgencyMasterPasswordLogin } from '../dist/setup.js'
import { LineAPI } from '../dist/line.js'
import {prepareMasterPasswordReset} from '../dist/master-password-reset.js'
import {verifyPassword} from '../dist/auth.js'
import {scope,tx} from '../dist/core.js'

// 代理店マスター交代のセルフサービス化の結合試験。
// 現マスター本人が自法人分だけ招待・切り替えできること、マスターでない代理店スタッフと
// 非代理店アカウントは引き続き403であること、監督者（北村さん）経由が従来どおり動くことを検証する。
//
// RLS 前提: tenant_master の UPDATE は 019 では監督者ポリシー（night.platform_principal
// 照合）と所有者ロールに限られていたが、027 で night.agency_master 照合のセルフサービス
// ポリシーを追加し、platform.ts のゲート通過後に set_config するようになった。
// これにより現マスター本人の招待・切り替えまで本試験で検証する。

const origin = 'https://example.test'
const cfg = { origin, master: randomBytes(32), external: true, automation: true }
const bot = 'U' + '1'.repeat(32)
const messaging = '1234567890'
const pass = 'Only used in local tests!'
let pg, owner, pool, server, dir, base
let agencyInvite, master, staff, platform, plain
let alphaTenant, successorCookie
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

async function activate(invite, email, tenant, loginPath = '/auth/login') {
  expect(await post('/auth/activate', null,
    { invite: invite.invite_code, password: pass, code: await previousCode(invite.setup_key) }), 200)
  const auth = await post(loginPath, null, { tenant, email, password: pass, code: code(invite.setup_key) })
  expect(auth, 200)
  assert.ok(auth.cookie)
  return auth.cookie
}

const scopePath = tenant => '/platform/tenants/' + tenant + '/api/v1'
async function scoped(tenant, path, method = 'GET', data, cookie = platform) {
  const response = await send(scopePath(tenant) + path, { method, headers: { Origin: origin, Cookie: cookie,
    ...(data ? { 'Content-Type': 'application/json', ...idempotency() } : {}) },
  body: data ? JSON.stringify(data) : undefined })
  return { status: response.status, data: await response.json() }
}

before(async () => {
  const probe = createServer().listen(0, '127.0.0.1')
  await new Promise(resolve => probe.once('listening', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  dir = await mkdtemp(join(tmpdir(), 'night-agency-master-'))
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

  // 代理店（エール）の現マスター
  agencyInvite = await bootstrap(owner, cfg, { slug: 'alpha', name: 'エール', email: 'chief@example.test' })
  master = await activate(agencyInvite, 'chief@example.test', 'alpha')

  // マスターでない代理店スタッフ（マネージャー）。店舗作成とスタッフ招待は、
  // 代理店として紐づく前（アクセス制限が効く前）に済ませる。
  const store = expect(await post('/stores', master,
    { name: '一号店', address: '東京都', business_type: '接客飲食', responsible: '担当者',
      timezone: 'Asia/Tokyo', cutoff: '06:00' }, idempotency()), 201)
  const staffInvite = expect(await post('/staff/invites', master,
    { email: 'staff@example.test', role: 'manager', stores: [store.id] }, idempotency()), 201)
  staff = await activate(staffInvite, 'staff@example.test', 'alpha')

  // 監督者（北村さん）。この招待で alpha が代理店（agency）として紐づく
  const supervisorInvite = await inviteSupervisor(owner, cfg,
    { slug: 'lilu', name: 'リルコーポレーション', displayName: '北村さん', email: 'kitamura@example.test', agency: 'alpha' })
  expect(await post('/auth/activate', null,
    { invite: supervisorInvite.invite_code, password: pass, code: await previousCode(supervisorInvite.setup_key) }), 200)
  const login = await post('/auth/platform/login', null,
    { tenant: 'lilu', email: 'kitamura@example.test', password: pass, code: code(supervisorInvite.setup_key) })
  expect(login, 200)
  platform = login.cookie

  const session = expect(await request('/session', { cookie: master }), 200)
  assert.equal(session.actor.agency, true)
  assert.equal(session.actor.platform, false)
  alphaTenant = session.tenant.id

  // 非代理店の法人の管理者（agency フラグなし）
  const plainInvite = await bootstrap(owner, cfg, { slug: 'beta', name: '乙法人', email: 'chief@example.test' })
  plain = await activate(plainInvite, 'chief@example.test', 'beta')
  assert.equal(expect(await request('/session', { cookie: plain }), 200).actor.agency, false)
})

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve))
  await Promise.allSettled([pool?.end(), owner?.end()])
  if (pg) await pg.stop()
  if (dir) await rm(dir, { recursive: true, force: true })
})

test('北村さんだけが代理店作成店舗を削除・復元でき、他店・予約・権限・送信経路を保護する',async()=>{
  const session=async()=>expect(await request('/session',{cookie:master}),200).stores
  const before=await session()
  const name='テスト削除',id=expect(await post('/stores',master,{name,address:'東京都',business_type:'検証',
    responsible:'担当者',timezone:'Asia/Tokyo',cutoff:'06:00'},idempotency()),201).id
  const team=async()=>expect(await request('/platform/agencies/'+alphaTenant+'/team',{cookie:platform}),200)
  const path='/platform/agencies/'+alphaTenant+'/stores/'+id+'/archive'
  const other=expect(await request('/session',{cookie:plain}),200).tenant.id
  const input={action:'delete',name,revision:1,reason:'テスト終了',connections:[]}
  for(const cookie of [null,master,staff,plain])expect(await post(path,cookie,input,idempotency()),401)
  expect(await post(path.replace(alphaTenant,other),platform,input,idempotency()),404)
  expect(await post(path.replace(id,randomUUID()),platform,input,idempotency()),404)
  expect(await post(path,platform,{...input,name:'間違い'},idempotency()),400)
  expect(await post(path,platform,{...input,revision:2},idempotency()),409)
  const channel=randomUUID(),slot=randomUUID(),booking=randomUUID()
  await tx(pool,async db=>{
    await scope(db,alphaTenant,id)
    await db.query('INSERT INTO channel_route (id,tenant_id,store_id,messaging_id) VALUES ($1,$2,$3,$4)',[channel,alphaTenant,id,'1891234567'])
    await db.query(`INSERT INTO channel(id,tenant_id,store_id,label,purpose,owner_name,provider_id,bot_user_id,account_type,management_authority,credentials)
      VALUES ($1,$2,$3,'確認用','recruitment','担当','123456','U55555555555555555555555555555555','unverified','確認','dummy')`,[channel,alphaTenant,id])
    await db.query(`INSERT INTO interview_slot (id,tenant_id,store_id,channel_id,starts_at,ends_at,method,instructions,published)
      VALUES($1,$2,$3,$4,now()+interval '1 day',now()+interval '25 hours','onsite','検証',true)`,[slot,alphaTenant,id,channel])
    await db.query(`INSERT INTO interview_booking (id,tenant_id,store_id,channel_id,applicant_key,slot_id,applicant_name,status)
      VALUES($1,$2,$3,$4,'test',$5,'仮名','confirmed')`,[booking,alphaTenant,id,channel,slot])
  })
  expect(await post(path,platform,input,idempotency()),409)
  input.connections=[channel]
  assert.equal(expect(await post(path,platform,input,idempotency()),409).code,'STORE_HAS_BOOKINGS')
  assert.equal((await session()).length,before.length+1)
  await tx(pool,async db=>{
    await scope(db,alphaTenant,id)
    await db.query("UPDATE interview_booking SET status='cancelled' WHERE id=$1",[booking])
    await db.query("UPDATE store SET auto_enabled=true WHERE id=$1",[id])
  })
  const key=idempotency()
  const results=await Promise.all([post(path,platform,input,key),post(path,platform,input,key)])
  for(const result of results)assert.equal(expect(result,200).deleted,true)
  assert.deepEqual(await session(),before)
  expect(await request('/stores/'+id+'/connections',{cookie:master}),404)
  assert.equal((await pool.query('SELECT 1 FROM channel_route WHERE id=$1',[channel])).rowCount,0)
  const removed=await team()
  assert.ok(!removed.stores.some(s=>s.id===id))
  const deleted=removed.deleted_stores.find(s=>s.id===id)
  assert.equal(deleted.name,name)
  assert.equal(deleted.connections[0].id,channel)
  await tx(pool,async db=>{
    await scope(db,alphaTenant,id)
    assert.equal((await db.query('DELETE FROM store_archive WHERE store_id=$1',[id])).rowCount,0)
  })
  const restore={...input,action:'restore',revision:deleted.revision,reason:'誤操作の取り消し'}
  expect(await post(path,master,restore,idempotency()),401)
  expect(await post(path,platform,restore,idempotency()),200)
  expect(await post(path,platform,input,idempotency()),409)
  const restored=(await team()).stores.find(s=>s.id===id)
  assert.equal(restored.stopped,true)
  assert.equal(restored.auto_enabled,false)
  assert.equal((await pool.query('SELECT 1 FROM channel_route WHERE id=$1',[channel])).rowCount,1)
  await tx(pool,async db=>{
    await scope(db,alphaTenant,id)
    const {rows}=await db.query(`SELECT operation,reason,details FROM audit WHERE store_id=$1
      AND operation IN ('store.delete','store.restore') ORDER BY id`,[id])
    assert.deepEqual(rows.map(r=>r.reason),[input.reason,restore.reason])
    assert.ok(rows.every(r=>r.details.platform_staff_id))
    assert.equal((await db.query('SELECT status FROM interview_booking WHERE id=$1',[booking])).rows[0].status,'cancelled')
  })
})


test('マスターでない代理店スタッフと非代理店の管理者はマスター管理を使えない', async () => {
  expect(await request('/session', { cookie: staff }), 200)
  expect(await request('/agency-master', { cookie: staff }), 403)
  expect(await post('/agency-master/invite', staff, { address: 'nobody@example.test' }, idempotency()), 403)
  expect(await post('/agency-master/promote', staff, { pending: randomUUID() }), 403)
  expect(await request('/agency-master', { cookie: plain }), 403)
  expect(await post('/agency-master/invite', plain, { address: 'nobody@example.test' }, idempotency()), 403)
  expect(await post('/agency-master/promote', plain, { pending: randomUUID() }), 403)
})

test('監督者が有効マスター専用のリンクを発行・再発行・無効化でき、履歴や再試行にURLを返さない',async()=>{
  const address='only-the-master@example.test'
  const {tenant,invitation}=expect(await post('/platform/agencies',platform,{
    legal_name:'再設定の検証用代理店',slug:'reset-demo',email:address,password_only:true,
  },idempotency()),201)
  const path='/platform/agencies/'+tenant.id,issuePath=path+'/password-reset'
  const team=async()=>expect(await request(path+'/team',{cookie:platform}),200)
  const {members:[member]}=await team()
  const target={action:'issue',target:member.id,previous:null}
  expect(await post(issuePath,platform,target,idempotency()),404)
  expect(await post('/auth/activate',null,{invite:invitation.url.split('#')[1],password:pass}),200)
  const session=(await post('/auth/master/login',null,{tenant:tenant.slug,email:address,password:pass})).cookie
  expect(await request('/session',{cookie:session}),200)
  for(const bad of [null,master,session,staff])expect(await post(issuePath,bad,target,idempotency()),401)
  expect(await post(issuePath,platform,{...target,email:'alternate@example.test'},idempotency()),400)
  expect(await post(issuePath,platform,target),400)
  expect(await post(issuePath,platform,target,{...idempotency(),Origin:'https://other.example'}),403)
  expect(await post('/platform/agencies/'+alphaTenant+'/password-reset',platform,target,idempotency()),404)
  const different=expect(await request('/session',{cookie:plain}),200)
  expect(await post('/platform/agencies/'+different.tenant.id+'/password-reset',platform,{...target,target:different.actor.id},idempotency()),404)
  const nonMaster=expect(await request('/session',{cookie:staff}),200)
  expect(await post('/platform/agencies/'+alphaTenant+'/password-reset',platform,{...target,target:nonMaster.actor.id},idempotency()),404)
  const policy=url=>post('/auth/master/recovery/policy',null,{recovery:new URL(url).hash.slice(1)})
  const key=idempotency()
  const both=await Promise.all([post(issuePath,platform,target,key),post(issuePath,platform,target,key)])
  assert.deepEqual(both.map(r=>r.status).sort(),[200,409])
  const receipt=both.find(r=>r.status===200).data
  assert.equal(receipt.email,address)
  assert.ok(receipt.url.startsWith(origin+'/master/recovery/#'+tenant.id+'.'))
  const validityMs=24*60*60*1000
  assert.equal(Date.parse(receipt.expires_at)-Date.parse(receipt.at),validityMs)
  const supervisor=expect(await request('/platform/session',{cookie:platform}),200).actor.id
  // The database must reject a longer lifetime, even for the correct supervisor.
  await assert.rejects(tx(pool,async db=>{
    await scope(db,tenant.id,undefined,true)
    await db.query("SELECT set_config('night.platform_principal',$1,true)",[supervisor])
    await db.query('DELETE FROM master_password_reset WHERE tenant_id=$1 AND staff_id=$2',[tenant.id,member.id])
    await db.query(`INSERT INTO master_password_reset(tenant_id,staff_id,token_hash,expires_at)
      VALUES($1,$2,$3,statement_timestamp()+interval '24 hours 1 second')`,[tenant.id,member.id,randomUUID()])
  }),{code:'42501'})
  assert.doesNotMatch(JSON.stringify(both.find(r=>r.status===409)),/recovery\//)
  assert.equal(expect(await policy(receipt.url),200).mfa_required,false)
  const directory=(await team()).members[0]
  assert.equal(directory.active_recovery.link_id,receipt.link_id)
  assert.equal(directory.active_recovery.expires_at,receipt.expires_at)
  assert.equal(JSON.stringify(directory).includes(new URL(receipt.url).hash.slice(1)),false)
  expect(await post(issuePath,platform,target,idempotency()),409)
  const second=expect(await post(issuePath,platform,{...target,previous:receipt.link_id},idempotency()),200)
  assert.equal(Date.parse(second.expires_at)-Date.parse(second.at),validityMs)
  expect(await policy(receipt.url),400)
  expect(await policy(second.url),200)
  const revoke=previous=>post(issuePath,platform,{...target,action:'revoke',previous},idempotency())
  expect(await revoke(receipt.link_id),409)
  expect(await policy(second.url),200)
  expect(await revoke(second.link_id),200)
  expect(await policy(second.url),400)
  assert.equal((await team()).members[0].active_recovery,null)
  const final=expect(await post(issuePath,platform,target,idempotency()),200)
  expect(await request('/session',{cookie:session}),200)
  const recovery=new URL(final.url).hash.slice(1)
  const complete={recovery,password:'Only used in testing new password!'}
  expect(await post('/auth/master/recovery',null,complete),200)
  expect(await post('/auth/master/recovery',null,complete),400)
  expect(await request('/session',{cookie:session}),401)
  expect(await post('/auth/master/login',null,{tenant:tenant.slug,email:address,password:complete.password}),200)
  const updated=await team()
  assert.deepEqual(updated.members[0].recovery_history.map(e=>e.status),['completed','issued','revoked','issued','issued'])
  assert.equal(JSON.stringify(updated).includes(recovery),false)
  const audit=await tx(owner,async db=>{
    await scope(db,tenant.id,undefined,true)
    return (await db.query("SELECT details FROM audit WHERE operation='auth.master_recovery.issued'")).rows
  })
  assert.equal(audit.length,3)
  assert.equal(audit[0].details.platform_staff_id,expect(await request('/platform/session',{cookie:platform}),200).actor.id)
  assert.equal(JSON.stringify(audit).includes(recovery),false)
  expect(await request('/session',{cookie:master}),200)
})

test('代表・兼任・3人目を区別し、期限切れや無効化では本人の再設定を許可しない',async()=>{
  const {tenant,invitation}=expect(await post('/platform/agencies',platform,{
    legal_name:'個別宛先の検証',slug:'three-masters',email:'one@example.test',password_only:true,
  },idempotency()),201)
  const prefix='/platform/agencies/'+tenant.id
  const activateLink=async info=>expect(await post('/auth/activate',null,{invite:new URL(info.url).hash.slice(1),password:pass}),200)
  const reset=(id,previous=null)=>post(prefix+'/password-reset',platform,{action:'issue',target:id,previous},idempotency())
  await activateLink(invitation)
  for(const email of ['two@example.test','three@example.test']){
    const info=expect(await post(prefix+'/invite',platform,{email,role:'master',stores:[]},idempotency()),201)
    await activateLink(info)
    expect(await reset(info.id),404)
    expect(await post(prefix+'/approve',platform,{target:info.id}),200)
  }
  const {members}=expect(await request(prefix+'/team',{cookie:platform}),200)
  assert.equal(members.length,3)
  const [first,second,third]=members
  const links=[]
  for(const member of members)links.push(expect(await reset(member.id),200))
  assert.deepEqual(links.map(m=>m.email),members.map(m=>m.email))
  await tx(owner,async db=>{
    await scope(db,tenant.id,undefined,true)
    await db.query("UPDATE master_password_reset SET expires_at=clock_timestamp()-interval '1 second' WHERE staff_id=$1",[first.id])
    await db.query('UPDATE staff SET disabled_at=now() WHERE id=$1',[second.id])
  })
  expect(await reset(second.id),404)
  const check=i=>post('/auth/master/recovery/policy',null,{recovery:new URL(links[i].url).hash.slice(1)})
  expect(await check(0),400)
  expect(await post('/auth/master/recovery',null,{recovery:new URL(links[0].url).hash.slice(1),password:'Expired link must not work!'}),400)
  expect(await check(1),400)
  assert.equal(expect(await check(2),200).mfa_required,false)
  let latest=links[2]
  for(let i=0;i<4;i++)latest=expect(await reset(third.id,latest.link_id),200)
  expect(await reset(third.id,latest.link_id),429)
  expect(await post('/auth/master/recovery/policy',null,{recovery:new URL(latest.url).hash.slice(1)}),200)
  // Revoke must remain available even at the issuance limit.
  expect(await post(prefix+'/password-reset',platform,{action:'revoke',target:third.id,previous:latest.link_id},idempotency()),200)
})

test('現マスターのパスワード回復は登録メールへの一回限りリンクと既存MFAを必要とし、セッションだけを失効する',async()=>{
  const tenant='recovery-test',address='recovery@example.test',nextPassword='New password only for local test!'
  const invite=await bootstrap(owner,cfg,{slug:tenant,name:'回復検証用法人',email:address})
  const existing=await activate(invite,address,tenant)
  const {tenant:{id}}=expect(await request('/session',{cookie:existing}),200)
  // 実運用データに触れず、管理会社の検証用テナントを設定する。
  await tx(owner,async db=>{await scope(db,id,undefined,true);await db.query('UPDATE tenant SET agency_operations_only=true WHERE id=$1',[id])})
  const target={tenant,address}
  await assert.rejects(prepareMasterPasswordReset(owner,cfg,{...target,address:'other@example.test'}))
  await assert.rejects(prepareMasterPasswordReset(pool,cfg,target),{code:'42501'})
  const issued=await prepareMasterPasswordReset(owner,cfg,target)
  assert.equal(issued.email,address)
  assert.equal(issued.expires_at-issued.at,30*60*1000)
  const recovery=new URL(issued.url).hash.slice(1)
  expect(await request('/session',{cookie:existing}),200)
  const badCode=String((Number(code(invite.setup_key))+1)%1000000).padStart(6,'0')
  expect(await post('/auth/master/recovery',null,{recovery,password:nextPassword,code:badCode}),400)
  expect(await request('/session',{cookie:existing}),200)
  const proof=code(invite.setup_key,1)
  expect(await post('/auth/master/recovery',null,{recovery,password:nextPassword,code:proof}),200)
  expect(await request('/session',{cookie:existing}),401)
  expect(await post('/auth/master/recovery',null,{recovery,password:nextPassword,code:proof}),400)
  const hashes=await tx(owner,async db=>{await scope(db,id,undefined,true);return (await db.query('SELECT password_hash FROM staff WHERE email=$1',[address])).rows[0]})
  assert.equal(await verifyPassword(nextPassword,hashes.password_hash),true)
  assert.equal(await verifyPassword(pass,hashes.password_hash),false)
  expect(await request('/session',{cookie:master}),200)
  expect(await request('/platform/session',{cookie:platform}),200)
})

test('代理店の現マスターは自法人で後任を招待し、切り替えまで完結できる', async () => {
  const before = expect(await request('/agency-master', { cookie: master }), 200)
  assert.equal(before.current_email, 'chief@example.test')
  assert.equal(before.pending_id, null)

  const invite = expect(await post('/agency-master/invite', master,
    { address: 'successor@example.test' }, idempotency()), 201)
  const pending = expect(await request('/agency-master', { cookie: master }), 200)
  assert.equal(pending.pending_id, invite.id)
  assert.equal(pending.pending_email, 'successor@example.test')
  assert.equal(pending.pending_active, false)

  // 有効化前の切り替えは従来どおり 409
  expect(await post('/agency-master/promote', master, { pending: invite.id }), 409)

  expect(await post('/auth/activate', null,
    { invite: invite.invite_code, password: pass, code: await previousCode(invite.setup_key) }), 200)
  const ready = expect(await request('/agency-master', { cookie: master }), 200)
  assert.equal(ready.pending_active, true)

  const promoted = expect(await post('/agency-master/promote', master, { pending: invite.id }), 200)
  assert.equal(promoted.current_email, 'successor@example.test')
  assert.equal(promoted.pending_id, null)

  // 前任者は自分のセッションもマスター資格も失う
  expect(await request('/session', { cookie: master }), 401)
  expect(await request('/agency-master', { cookie: master }), 401)
  expect(await post('/auth/login', null,
    { tenant: 'alpha', email: 'chief@example.test', password: pass, code: code(agencyInvite.setup_key, 1) }), 401)

  // 後任がマスターとしてログインし、マスター管理を開ける
  const auth = await post('/auth/master/login', null,
    { tenant: 'alpha', email: 'successor@example.test', password: pass, code: code(invite.setup_key) })
  expect(auth, 200)
  successorCookie = auth.cookie
  const state = expect(await request('/agency-master', { cookie: successorCookie }), 200)
  assert.equal(state.current_email, 'successor@example.test')
})

test('監督者（北村さん）は従来どおりスコープ経由で代理店マスターを管理できる', async () => {
  expect(await post('/platform/tenants/' + alphaTenant + '/enter', platform, {}), 200)
  // 現在のマスターが誰かには依存しない（上のセルフサービス試験の成否で変わるため）
  const state = expect(await scoped(alphaTenant, '/agency-master'), 200)
  assert.equal(typeof state.current_email, 'string')

  const invite = expect(await scoped(alphaTenant, '/agency-master/invite', 'POST',
    { address: 'final@example.test' }), 201)
  expect(await scoped(alphaTenant, '/agency-master/promote', 'POST', { pending: invite.id }), 409)
  expect(await post('/auth/activate', null,
    { invite: invite.invite_code, password: pass, code: await previousCode(invite.setup_key) }), 200)
  const promoted = expect(await scoped(alphaTenant, '/agency-master/promote', 'POST',
    { pending: invite.id }), 200)
  assert.equal(promoted.current_email, 'final@example.test')
  assert.equal(promoted.pending_id, null)
  // 監督者の切り替えで前任者のセッションが終了することは g1 側でも検証している
})

test('兼任マスターは2名が個別認証で全店舗を運用し、片方だけを引き継げる',async()=>{
  const tenant='joint-masters',firstEmail='first@example.test',secondEmail='second@example.test',nextEmail='next@example.test'
  const firstInvite=await bootstrap(owner,cfg,{slug:tenant,name:'兼任マスター検証',email:firstEmail})
  const first=await activate(firstInvite,firstEmail,tenant)
  const {tenant:{id}}=expect(await request('/session',{cookie:first}),200)
  await tx(owner,async db=>{await scope(db,id,undefined,true);await db.query('UPDATE tenant SET agency_operations_only=true WHERE id=$1',[id])})
  const storeData=name=>({name,address:'東京都',business_type:'検証',responsible:'検証担当',timezone:'Asia/Tokyo',cutoff:'06:00'})
  const firstStore=expect(await post('/stores',first,storeData('一号店'),idempotency()),201).id
  const original=expect(await request('/agency-master',{cookie:first}),200)
  assert.deepEqual(original.masters.map(m=>m.email),[firstEmail])
  assert.equal(original.master_limit,3)
  const pending=expect(await post('/agency-master/invite',first,{address:secondEmail,mode:'add'},idempotency()),201)
  assert.equal(expect(await request('/agency-master',{cookie:first}),200).pending_mode,'add')
  expect(await post('/agency-master/promote',first,{pending:pending.id}),409)
  const loginInput={tenant,email:secondEmail,password:pass,code:code(pending.setup_key)}
  expect(await post('/auth/activate',null,{invite:pending.invite_code,password:pass,code:await previousCode(pending.setup_key)}),200)
  expect(await post('/auth/master/login',null,loginInput),401)
  expect(await post('/agency-master/promote',first,{pending:pending.id}),409)
  expect(await post('/agency-master/promote',first,{pending:pending.id,mode:'replace',replace_id:original.current_id}),409)
  const joint=expect(await post('/agency-master/promote',first,{pending:pending.id,mode:'add'}),200)
  assert.deepEqual(joint.masters.map(m=>m.email),[firstEmail,secondEmail])
  expect(await request('/session',{cookie:first}),200)
  const secondLogin=await post('/auth/master/login',null,{...loginInput,code:code(pending.setup_key)})
  expect(secondLogin,200)
  const second=secondLogin.cookie
  assert.notEqual(first,second)
  assert.equal(expect(await request('/session',{cookie:second}),200).actor.role,'admin')
  const secondStore=expect(await post('/stores',second,storeData('二号店'),idempotency()),201).id
  assert.deepEqual(new Set(expect(await request('/session',{cookie:first}),200).stores.map(s=>s.id)),new Set([firstStore,secondStore]))
  assert.deepEqual(new Set(expect(await request('/session',{cookie:second}),200).stores.map(s=>s.id)),new Set([firstStore,secondStore]))
  assert.deepEqual(new Set(expect(await request('/store-health',{cookie:first}),200).map(s=>s.id)),new Set([firstStore,secondStore]))
  assert.deepEqual(new Set(expect(await request('/store-health',{cookie:second}),200).map(s=>s.id)),new Set([firstStore,secondStore]))
  expect(await request('/stores/'+firstStore+'/connections',{cookie:second}),200)
  expect(await request('/stores/'+secondStore+'/connections',{cookie:first}),200)
  const linked=expect(await post('/stores/'+secondStore+'/connections',second,{
    label:'兼任マスターの採用LINE',purpose:'recruitment',owner_name:'検証店舗',provider_id:'2000000010',
    messaging_id:messaging,account_type:'unverified',management_authority:'検証のみ',
    access_token:'local-test-token-for-co-master',channel_secret:'a'.repeat(32),token_type:'console',
  },idempotency()),201)
  assert.equal(expect(await request('/stores/'+secondStore+'/connections',{cookie:first}),200)[0].id,linked.id)
  expect(await request('/stores/'+firstStore+'/connections',{cookie:plain}),404)
  expect(await request('/platform/session',{cookie:second}),401)
  const third=expect(await post('/agency-master/invite',second,{address:'third@example.test',mode:'add'},idempotency()),201)
  assert.equal(expect(await request('/agency-master',{cookie:second}),200).pending_id,third.id)
  expect(await post('/agency-master/invite',second,{address:firstEmail,mode:'replace',replace_id:pending.id},idempotency()),409)
  // Both members can recover their own password, not other tenants' credentials.
  assert.equal((await prepareMasterPasswordReset(owner,cfg,{tenant,address:secondEmail})).email,secondEmail)
  const replacement=expect(await post('/agency-master/invite',second,{address:nextEmail,mode:'replace',replace_id:original.current_id},idempotency()),201)
  const ready=expect(await request('/agency-master',{cookie:second}),200)
  assert.equal(ready.pending_replace_email,firstEmail)
  expect(await post('/agency-master/promote',second,{pending:replacement.id}),409)
  expect(await request('/session',{cookie:first}),200)
  expect(await post('/auth/activate',null,{invite:replacement.invite_code,password:pass,code:await previousCode(replacement.setup_key)}),200)
  expect(await post('/agency-master/promote',second,{pending:replacement.id,mode:'replace',replace_id:pending.id}),409)
  expect(await post('/agency-master/promote',second,{pending:replacement.id,mode:'add'}),409)
  const handed=expect(await post('/agency-master/promote',second,{pending:replacement.id,mode:'replace',replace_id:original.current_id}),200)
  assert.deepEqual(handed.masters.map(m=>m.email),[nextEmail,secondEmail])
  expect(await request('/session',{cookie:first}),401)
  expect(await request('/session',{cookie:second}),200)
  const nextLogin=await post('/auth/master/login',null,{tenant,email:nextEmail,password:pass,code:code(replacement.setup_key)})
  expect(nextLogin,200)
  assert.equal(expect(await request('/agency-master',{cookie:nextLogin.cookie}),200).masters.length,2)
  // The continuing master can also hand over their own seat, or revoke it.
  const removed=expect(await post('/agency-master/remove',nextLogin.cookie,{target:pending.id}),200)
  assert.deepEqual(removed.masters.map(m=>m.email),[nextEmail])
  expect(await request('/session',{cookie:second}),401)
  expect(await post('/agency-master/remove',nextLogin.cookie,{target:replacement.id}),409)
  await assert.rejects(prepareMasterPasswordReset(owner,cfg,{tenant,address:secondEmail}))
  // DB membership remains tenant-scoped and non-authorized application requests cannot change it.
  await tx(pool,async db=>{await scope(db,id);assert.equal((await db.query('UPDATE tenant_master SET co_staff_id=$1 WHERE tenant_id=$2',[pending.id,id])).rowCount,0)})
})

test('既に有効な店舗担当者の兼任昇格は最終確定までは権限を変えない',async()=>{
  const tenant='existing-co-master',address='master@example.test',staffAddress='operator@example.test'
  const primaryInvite=await bootstrap(owner,cfg,{slug:tenant,name:'既存担当者検証',email:address})
  const primary=await activate(primaryInvite,address,tenant)
  const store=expect(await post('/stores',primary,{name:'担当店舗',address:'東京都',business_type:'検証',responsible:'担当',timezone:'Asia/Tokyo',cutoff:'06:00'},idempotency()),201)
  const existingInvite=expect(await post('/staff/invites',primary,{email:staffAddress,role:'manager',stores:[store.id]},idempotency()),201)
  const existing=await activate(existingInvite,staffAddress,tenant)
  const {tenant:{id}}=expect(await request('/session',{cookie:primary}),200)
  await tx(owner,async db=>{await scope(db,id,undefined,true);await db.query('UPDATE tenant SET agency_operations_only=true WHERE id=$1',[id])})
  const proposal=expect(await post('/agency-master/invite',primary,{address:staffAddress,mode:'add'},idempotency()),201)
  assert.equal(proposal.existing_active,true)
  assert.equal(proposal.invite_code,undefined)
  assert.equal(expect(await request('/session',{cookie:existing}),200).actor.role,'manager')
  expect(await request('/agency-master',{cookie:existing}),403)
  expect(await post('/agency-master/promote',primary,{pending:proposal.id,mode:'add'}),200)
  expect(await request('/session',{cookie:existing}),401)
  const promoted=await post('/auth/master/login',null,{tenant,email:staffAddress,password:pass,code:code(existingInvite.setup_key,1)})
  expect(promoted,200)
  assert.equal(expect(await request('/session',{cookie:promoted.cookie}),200).actor.role,'admin')
  expect(await request('/session',{cookie:primary}),200)
})


test('法人IDの大文字小文字を区別せず、法人IDの変更後も既存の法人・店舗・マスターを保持する',async()=>{
  const address='rename-master@example.test',old='old-rename-agency',next='YEEELL'
  const invite=await bootstrap(owner,cfg,{slug:old,name:'法人ID変更検証',email:address})
  const oldCookie=await activate(invite,address,old.toUpperCase(),'/auth/master/login')
  const prior=expect(await request('/session',{cookie:oldCookie}),200)
  const store=expect(await post('/stores',oldCookie,{name:'維持する店舗',address:'東京都',business_type:'検証',responsible:'担当',timezone:'Asia/Tokyo',cutoff:'06:00'},idempotency()),201)
  await tx(owner,async db=>{await scope(db,prior.tenant.id,undefined,true);await db.query('UPDATE tenant SET agency_operations_only=true WHERE id=$1',[prior.tenant.id])})
  await assert.rejects(renameAgencyLoginId(owner,old,'BETA'))
  assert.equal((await renameAgencyLoginId(owner,old,next)).login_id,next)
  const current=expect(await request('/session',{cookie:oldCookie}),200)
  assert.equal(current.tenant.id,prior.tenant.id);assert.equal(current.tenant.slug,next)
  assert.ok(current.stores.some(s=>s.id===store.id))
  assert.equal(current.actor.id,prior.actor.id)
  expect(await post('/auth/master/login',null,{tenant:old,email:address,password:pass,code:code(invite.setup_key,1)}),401)
  const login=expect(await post('/auth/master/login',null,{tenant:next.toLowerCase(),email:address,password:pass,code:code(invite.setup_key,1)}),200)
  assert.ok(login)
  await assert.rejects(bootstrap(owner,cfg,{slug:'yeeell',name:'別法人',email:'other@example.test'}))
})


test('2名の個別招待リンクは独立し、両名が本人登録するまで旧マスター権限を維持する',async()=>{
  const tenant='pair-agency',address='pair-old@example.test',firstEmail='pair-first@example.test',secondEmail='pair-second@example.test'
  const invite=await bootstrap(owner,cfg,{slug:tenant,name:'2名引き継ぎ検証',email:address})
  const oldCookie=await activate(invite,address,tenant,'/auth/master/login')
  const prior=expect(await request('/session',{cookie:oldCookie}),200)
  const store=expect(await post('/stores',oldCookie,{name:'引継ぎ対象店舗',address:'東京都',business_type:'検証',responsible:'担当',timezone:'Asia/Tokyo',cutoff:'06:00'},idempotency()),201)
  await tx(owner,async db=>{await scope(db,prior.tenant.id,undefined,true);await db.query('UPDATE tenant SET agency_operations_only=true WHERE id=$1',[prior.tenant.id])})
  expect(await post('/agency-master/pair/invite',staff,{addresses:[firstEmail,secondEmail]},idempotency()),403)
  expect(await post('/agency-master/pair/invite',oldCookie,{addresses:[firstEmail,firstEmail]},idempotency()),400)
  const pair=expect(await post('/agency-master/pair/invite',oldCookie,{addresses:[firstEmail,secondEmail]},idempotency()),201)
  assert.equal(pair.candidates.length,2);assert.notEqual(pair.candidates[0].url,pair.candidates[1].url)
  const [a,b]=pair.candidates.map(c=>new URL(c.url).hash.slice(1))
  const infoA=expect(await post('/auth/master/enrollment',null,{invite:a}),200)
  const infoB=expect(await post('/auth/master/enrollment',null,{invite:b}),200)
  assert.equal(infoA.email,firstEmail);assert.equal(infoB.email,secondEmail);assert.notEqual(infoA.setup_key,infoB.setup_key);assert.ok(infoA.qr.startsWith('data:image/png;base64,'))
  assert.equal(infoA.login_id,tenant)
  const enrollmentPage=await send('/master/enrollment/');assert.equal(enrollmentPage.status,200);assert.match(await enrollmentPage.text(),/代理店担当者の登録/)
  expect(await post('/agency-master/pair/confirm',oldCookie,{id:pair.id}),409)
  expect(await post('/agency-master/invite',oldCookie,{address:'conflict@example.test',mode:'add'},idempotency()),409)
  expect(await post('/auth/activate',null,{invite:a,password:pass,code:await previousCode(infoA.setup_key)}),200)
  expect(await post('/auth/master/enrollment',null,{invite:a}),400)
  expect(await post('/auth/master/login',null,{tenant,email:firstEmail,password:pass,code:code(infoA.setup_key)}),401)
  expect(await request('/session',{cookie:oldCookie}),200)
  expect(await post('/agency-master/pair/confirm',oldCookie,{id:pair.id}),409)
  const renewed=expect(await post('/agency-master/pair/invite',oldCookie,{addresses:[firstEmail,secondEmail]},idempotency()),201)
  assert.equal(renewed.candidates[0].active,true);assert.equal(renewed.candidates[0].url,undefined);assert.notEqual(renewed.candidates[1].url,pair.candidates[1].url)
  expect(await post('/auth/master/enrollment',null,{invite:b}),400)
  const b2=new URL(renewed.candidates[1].url).hash.slice(1),updatedB=expect(await post('/auth/master/enrollment',null,{invite:b2}),200)
  expect(await post('/auth/activate',null,{invite:b2,password:pass,code:await previousCode(updatedB.setup_key)}),200)
  assert.equal(expect(await request('/agency-master',{cookie:oldCookie}),200).pair.candidates.every(c=>c.active),true)
  expect(await post('/agency-master/pair/confirm',oldCookie,{id:pair.id}),200)
  expect(await request('/session',{cookie:oldCookie}),401)
  for(const [email,key] of [[firstEmail,infoA.setup_key],[secondEmail,updatedB.setup_key]]){
    const auth=await post('/auth/master/login',null,{tenant:tenant.toUpperCase(),email,password:pass,code:code(key)})
    expect(auth,200)
    const current=expect(await request('/session',{cookie:auth.cookie}),200);assert.equal(current.tenant.id,prior.tenant.id);assert.ok(current.stores.some(s=>s.id===store.id));assert.equal(current.actor.platform,false)
    assert.equal(expect(await request('/agency-master',{cookie:auth.cookie}),200).masters.length,2)
  }
})

test('エールの新2名だけはパスワード認証で登録でき、北村さんと既存マスターのMFAは維持される',async()=>{
  const tenant='password-agency',email='previous@example.test',first='new-one@example.test',second='new-two@example.test'
  const old=await bootstrap(owner,cfg,{slug:tenant,name:'パスワード引継ぎ検証',email})
  const oldCookie=await activate(old,email,tenant,'/auth/master/login')
  const prior=expect(await request('/session',{cookie:oldCookie}),200)
  await tx(owner,async db=>{await scope(db,prior.tenant.id,undefined,true);await db.query('UPDATE tenant SET agency_operations_only=true WHERE id=$1',[prior.tenant.id])})
  assert.equal(expect(await post('/auth/master/login',null,{tenant,email,password:pass}),400).code,'MFA_REQUIRED')
  assert.equal(expect(await post('/auth/platform/login',null,{tenant:'lilu',email:'kitamura@example.test',password:pass}),400).code,'MFA_REQUIRED')
  const pair=expect(await post('/agency-master/pair/invite',oldCookie,{addresses:[first,second],mfa_required:false},idempotency()),201)
  assert.equal(pair.mfa_required,false)
  expect(await post('/agency-master/pair/invite',oldCookie,{addresses:[first,second],mfa_required:true},idempotency()),409)
  for(const c of pair.candidates){const token=new URL(c.url).hash.slice(1),info=expect(await post('/auth/master/enrollment',null,{invite:token}),200);assert.equal(info.mfa_required,false);assert.equal(info.setup_key,undefined);assert.equal(info.qr,undefined);assert.equal(info.email,c.email);expect(await post('/auth/activate',null,{invite:token,password:pass}),200);expect(await post('/auth/activate',null,{invite:token,password:pass}),400);expect(await post('/auth/master/login',null,{tenant,email:c.email,password:pass}),401)}
  expect(await request('/session',{cookie:oldCookie}),200)
  expect(await post('/agency-master/pair/confirm',oldCookie,{id:pair.id}),200)
  expect(await request('/session',{cookie:oldCookie}),401)
  for(const recipient of [first,second]){const auth=await post('/auth/master/login',null,{tenant:tenant.toUpperCase(),email:recipient,password:pass});expect(auth,200);const session=expect(await request('/session',{cookie:auth.cookie}),200);assert.equal(session.tenant.id,prior.tenant.id);assert.equal(session.actor.platform,false);assert.equal(expect(await request('/agency-master',{cookie:auth.cookie}),200).masters.length,2);expect(await post('/auth/platform/login',null,{tenant,email:recipient,password:pass}),401)}
  const reset=await prepareMasterPasswordReset(owner,cfg,{tenant,address:first}),recovery=new URL(reset.url).hash.slice(1)
  const password2='New-Demo-Password-123456';expect(await post('/auth/master/recovery',null,{recovery,password:password2}),200)
  expect(await post('/auth/master/login',null,{tenant,email:first,password:pass}),401)
  expect(await post('/auth/master/login',null,{tenant,email:first,password:password2}),200)
})


test('進行中の2名招待を3名へ拡張しても元のリンクは有効、3名の登録後のみ権限付与',async()=>{
  // Isolate this local test's login-rate bucket from earlier independent test tenants.
  await owner.query('DELETE FROM night.auth_rate')
  const tenant='three-agency',email='old-three@example.test',addresses=['one-three@example.test','two-three@example.test','three-three@example.test']
  const original=await bootstrap(owner,cfg,{slug:tenant,name:'3人引継ぎ検証',email})
  const oldCookie=await activate(original,email,tenant,'/auth/master/login')
  const prior=expect(await request('/session',{cookie:oldCookie}),200)
  await tx(owner,async db=>{await scope(db,prior.tenant.id,undefined,true);await db.query('UPDATE tenant SET agency_operations_only=true WHERE id=$1',[prior.tenant.id])})
  const pair=expect(await post('/agency-master/pair/invite',oldCookie,{addresses:addresses.slice(0,2),mfa_required:false},idempotency()),201)
  const extend=address=>post('/agency-master/pair/extend',oldCookie,{id:pair.id,address},idempotency())
  expect(await extend(addresses[0]),409)
  const third=expect(await extend(addresses[2]),201)
  expect(await extend('fourth-three@example.test'),409)
  const all=[...pair.candidates,...third.candidates]
  assert.equal(expect(await request('/agency-master',{cookie:oldCookie}),200).pair.candidates.length,3)
  for(const c of all){const token=new URL(c.url).hash.slice(1);const info=expect(await post('/auth/master/enrollment',null,{invite:token}),200);assert.equal(info.email,c.email);assert.equal(info.mfa_required,false);expect(await post('/auth/activate',null,{invite:token,password:pass}),200);expect(await post('/auth/master/login',null,{tenant,email:c.email,password:pass}),401);if(c!==all[2])expect(await post('/agency-master/pair/confirm',oldCookie,{id:pair.id}),409)}
  expect(await post('/agency-master/pair/confirm',oldCookie,{id:pair.id}),200)
  expect(await request('/session',{cookie:oldCookie}),401)
  const cookies=[]
  for(const address of addresses){const auth=await post('/auth/master/login',null,{tenant,email:address,password:pass});expect(auth,200);cookies.push(auth.cookie);assert.deepEqual(expect(await request('/agency-master',{cookie:auth.cookie}),200).masters.map(m=>m.email),addresses);expect(await post('/auth/platform/login',null,{tenant,email:address,password:pass}),401)}
  expect(await post('/agency-master/invite',cookies[2],{address:'fourth-three@example.test',mode:'add'},idempotency()),409)
  await prepareMasterPasswordReset(owner,cfg,{tenant,address:addresses[2]})
  expect(await post('/agency-master/remove',cookies[2],{target:all[0].id}),200)
  expect(await request('/session',{cookie:cookies[0]}),401)
  expect(await request('/session',{cookie:cookies[1]}),200)
  assert.equal(expect(await request('/agency-master',{cookie:cookies[2]}),200).masters.length,2)
})

test('登録済みの担当者だけ先に承認し、前任・未登録リンクを維持してログインできる',async()=>{
  await owner.query('DELETE FROM night.auth_rate')
  const tenant='staged-agency',email='old-staged@example.test',addresses=['one-staged@example.test','two-staged@example.test','three-staged@example.test']
  const original=await bootstrap(owner,cfg,{slug:tenant,name:'個別有効化検証',email})
  const oldCookie=await activate(original,email,tenant,'/auth/master/login')
  const prior=expect(await request('/session',{cookie:oldCookie}),200)
  const store=expect(await post('/stores',oldCookie,{name:'維持する店舗',address:'東京都',business_type:'検証',responsible:'担当',timezone:'Asia/Tokyo',cutoff:'06:00'},idempotency()),201)
  await tx(owner,async db=>{await scope(db,prior.tenant.id,undefined,true);await db.query('UPDATE tenant SET agency_operations_only=true WHERE id=$1',[prior.tenant.id])})
  const pair=expect(await post('/agency-master/pair/invite',oldCookie,{addresses,mfa_required:false},idempotency()),201)
  const [a,b,c]=pair.candidates
  const token=x=>new URL(x.url).hash.slice(1)
  const approve=(cookie,target,id=pair.id)=>post('/agency-master/pair/approve-candidate',cookie,{id,target})
  expect(await approve(staff,c.id),403)
  expect(await approve(oldCookie,c.id),409)
  expect(await post('/auth/activate',null,{invite:token(c),password:pass}),200)
  expect(await post('/auth/master/login',null,{tenant,email:c.email,password:pass}),401)
  expect(await approve(oldCookie,c.id,randomUUID()),409)
  const enabled=expect(await approve(oldCookie,c.id),200)
  assert.deepEqual(enabled.masters.map(m=>m.email),[email,c.email]);assert.equal(enabled.pair.candidates[2].approved,true)
  expect(await request('/session',{cookie:oldCookie}),200)
  const third=await post('/auth/master/login',null,{tenant,email:c.email,password:pass});expect(third,200)
  assert.ok(expect(await request('/session',{cookie:third.cookie}),200).stores.some(s=>s.id===store.id))
  expect(await post('/auth/platform/login',null,{tenant,email:c.email,password:pass}),401)
  expect(await post('/agency-master/pair/confirm',third.cookie,{id:pair.id}),409)
  for(const candidate of [a,b]){assert.equal(expect(await post('/auth/master/enrollment',null,{invite:token(candidate)}),200).email,candidate.email);expect(await post('/auth/activate',null,{invite:token(candidate),password:pass}),200)}
  expect(await approve(oldCookie,a.id),200)
  expect(await approve(oldCookie,b.id),409)
  expect(await post('/agency-master/pair/confirm',oldCookie,{id:pair.id}),200)
  expect(await request('/session',{cookie:oldCookie}),401)
  expect(await request('/session',{cookie:third.cookie}),200)
  assert.deepEqual(expect(await request('/agency-master',{cookie:third.cookie}),200).masters.map(m=>m.email),addresses)
})


test('指定した管理会社の既存・将来のマスターだけパスワード認証に統一する',async()=>{
  await owner.query('DELETE FROM night.auth_rate')
  const tenant='password-only-policy',address='policy-master@example.test',next='policy-new@example.test',member='ordinary@example.test'
  const original=await bootstrap(owner,cfg,{slug:tenant,name:'認証方式検証',email:address})
  const oldCookie=await activate(original,address,tenant,'/auth/master/login')
  const prior=expect(await request('/session',{cookie:oldCookie}),200)
  const store=expect(await post('/stores',oldCookie,{name:'維持する店舗',address:'東京都',business_type:'検証',responsible:'担当',timezone:'Asia/Tokyo',cutoff:'06:00'},idempotency()),201)
  const staffInvite=expect(await post('/staff/invites',oldCookie,{email:member,role:'manager',stores:[store.id]},idempotency()),201)
  await activate(staffInvite,member,tenant)
  await tx(owner,async db=>{await scope(db,prior.tenant.id,undefined,true);await db.query('UPDATE tenant SET agency_operations_only=true WHERE id=$1',[prior.tenant.id])})
  expect(await post('/auth/master/login',null,{tenant,email:address,password:pass}),400)
  const previous=await prepareMasterPasswordReset(owner,cfg,{tenant,address}),previousToken=new URL(previous.url).hash.slice(1)
  assert.equal(expect(await post('/auth/master/recovery/policy',null,{recovery:previousToken}),200).mfa_required,true)
  await assert.rejects(enableAgencyMasterPasswordLogin(owner,'lilu'))
  await assert.rejects(enableAgencyMasterPasswordLogin(owner,'beta'))
  assert.equal((await enableAgencyMasterPasswordLogin(owner,tenant.toUpperCase())).changed,true)
  assert.equal((await enableAgencyMasterPasswordLogin(owner,tenant)).changed,false)
  expect(await request('/session',{cookie:oldCookie}),200)
  const current=await post('/auth/master/login',null,{tenant,email:address,password:pass});expect(current,200)
  assert.equal(expect(await request('/agency-master',{cookie:current.cookie}),200).password_only,true)
  expect(await post('/auth/master/login',null,{tenant,email:address,password:'wrong'}),401)
  expect(await post('/auth/login',null,{tenant,email:member,password:pass}),400)
  expect(await post('/auth/platform/login',null,{tenant:'lilu',email:'kitamura@example.test',password:pass}),400)
  expect(await post('/auth/master/login',null,{tenant:'beta',email:'chief@example.test',password:pass}),400)
  expect(await post('/auth/master/recovery/policy',null,{recovery:previousToken}),400)
  const reset=await prepareMasterPasswordReset(owner,cfg,{tenant,address}),token=new URL(reset.url).hash.slice(1)
  assert.equal(expect(await post('/auth/master/recovery/policy',null,{recovery:token}),200).mfa_required,false)
  const added=expect(await post('/agency-master/invite',current.cookie,{address:next,mode:'add'},idempotency()),201)
  assert.ok(added.url);assert.equal(added.setup_key,undefined)
  const invite=new URL(added.url).hash.slice(1)
  assert.equal(expect(await post('/auth/master/enrollment',null,{invite}),200).mfa_required,false)
  expect(await post('/auth/activate',null,{invite,password:pass}),200)
  expect(await post('/auth/master/login',null,{tenant,email:next,password:pass}),401)
  expect(await post('/agency-master/promote',current.cookie,{pending:added.id,mode:'add'}),200)
  const nextLogin=await post('/auth/master/login',null,{tenant,email:next,password:pass});expect(nextLogin,200)
  expect(await post('/auth/platform/login',null,{tenant,email:next,password:pass}),401)
  const pair=expect(await post('/agency-master/pair/invite',current.cookie,{addresses:['policy-one@example.test','policy-two@example.test'],mfa_required:true},idempotency()),201)
  assert.equal(pair.mfa_required,false)
  for(const c of pair.candidates){const invite=new URL(c.url).hash.slice(1);assert.equal(expect(await post('/auth/master/enrollment',null,{invite}),200).mfa_required,false)}
  expect(await post('/auth/master/recovery',null,{recovery:token,password:'New-Demo-Password-123456'}),200)
  expect(await request('/session',{cookie:oldCookie}),401)
  expect(await post('/auth/master/login',null,{tenant,email:address,password:'New-Demo-Password-123456'}),200)
})
