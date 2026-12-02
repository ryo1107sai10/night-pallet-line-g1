import assert from 'node:assert/strict'
import {test,before,after} from 'node:test'
import {randomBytes,randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import EmbeddedPostgres from 'embedded-postgres'
import {Secret,TOTP} from 'otpauth'
import {previousCode} from './helpers/totp.mjs'
import {createApp} from '../dist/app.js'
import {poolFor,scope,tx} from '../dist/core.js'
import {bootstrap,migrate} from '../dist/setup.js'
import {InterviewGoogle,googleBusy} from '../dist/interview-availability.js'
import {expireCalendarRequests} from '../dist/calendar-link-request.js'

const origin='https://example.test',cfg={origin,master:randomBytes(32),external:true},password='Synthetic-local-password-2026!'
const expected='shop-owner@example.test',group='shop-calendar@group.calendar.google.com',otherGroup='other-calendar@group.calendar.google.com'
const service='calendar-test@fixture.iam.gserviceaccount.com',freeBusyScope='https://www.googleapis.com/auth/calendar.events.freebusy',listScope='https://www.googleapis.com/auth/calendar.calendarlist.readonly'
let pg,owner,pool,server,dir,base,admin,tenant,store,store2,foreign,foreignStore,writer=false,failBusy=false
const google=new InterviewGoogle(cfg,{clientId:'fixture-google-client',secret:'fixture-google-secret'},async(url,opts)=>{
  const target=new URL(url)
  if(target.hostname==='oauth2.googleapis.com'){
    const code=opts.body.get('code')
    return Response.json({access_token:code==='wrong-account'?'wrong-access':'fixture-access',refresh_token:'fixture-refresh',expires_in:3600,scope:code==='missing-scope'?listScope:listScope+' '+freeBusyScope})
  }
  if(target.pathname.endsWith('/calendarList/primary'))return Response.json({id:opts.headers.Authorization==='Bearer wrong-access'?'other@example.test':expected,primary:true,accessRole:'owner'})
  if(target.pathname.endsWith('/calendarList'))return Response.json({items:[
    {id:expected,summary:'メイン',primary:true,accessRole:'owner'},
    {id:group,summary:'店舗専用',accessRole:'owner'},
    {id:otherGroup,summary:'別の共有カレンダー',accessRole:'reader'}
  ]})
  if(target.pathname.endsWith('/freeBusy')){
    const query=JSON.parse(opts.body),id=query.items[0].id
    return Response.json({calendars:{[id]:failBusy?{errors:[{reason:'forbidden'}]}:{busy:[{start:query.timeMin,end:new Date(Date.parse(query.timeMin)+1800000).toISOString()}]}}})
  }
  if(target.hostname==='metadata.google.internal')return Response.json({access_token:'fixture-runtime-token'})
  if(target.hostname==='iamcredentials.googleapis.com')return Response.json({accessToken:'fixture-managed-token',expireTime:new Date(Date.now()+900000).toISOString()})
  if(target.pathname.includes('/acl/'))return Response.json({role:writer?'writer':'reader',scope:{type:'user',value:service}})
  throw Error('Unexpected mocked Google request '+target.pathname)
},[],service,false)
const call=async(path,{method='GET',cookie=null,data}={})=>{
  const r=await fetch(base+'/api/v1'+path,{method,headers:{Origin:origin,...(cookie?{Cookie:cookie}:{}),...(data===undefined?{}:{'Content-Type':'application/json','Idempotency-Key':randomUUID()})},body:data===undefined?undefined:JSON.stringify(data)})
  return {status:r.status,data:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0],setCookie:r.headers.get('set-cookie')}
}
const expect=(r,status)=>{assert.equal(r.status,status,JSON.stringify(r.data));return r.data}
const root=id=>'/stores/'+id+'/interviews/availability'
const issue=(id=store,want_write=false,cookie=admin)=>call(root(id)+'/google/request',{method:'POST',cookie,data:{email:expected,want_write}})
const publicPost=(path,data,cookie)=>call('/calendar-connect/'+path,{method:'POST',data,cookie})
const tokenOf=d=>new URL(d.url).hash.slice(1)
const start=async token=>{
  const r=await publicPost('start',{token});const data=expect(r,200);const url=new URL(data.url)
  assert.equal(url.origin,'https://accounts.google.com')
  assert.equal(url.searchParams.get('access_type'),'offline')
  assert.equal(url.searchParams.get('code_challenge_method'),'S256')
  assert.equal(url.searchParams.get('scope'),listScope+' '+freeBusyScope)
  assert.match(r.setCookie,/HttpOnly; SameSite=Lax/)
  return {state:url.searchParams.get('state').split('.')[1],cookie:r.cookie}
}
const callback=(session,code='valid-account')=>publicPost('return',{state:session.state,code},session.cookie)
const overview=async(id=store,cookie=admin)=>expect(await call(root(id),{cookie}),200)
const access=async(slug,address)=>{
  const inv=await bootstrap(owner,cfg,{slug,name:'架空法人',email:address})
  expect(await call('/auth/activate',{method:'POST',data:{invite:inv.invite_code,password,code:await previousCode(inv.setup_key)}}),200)
  const login=await call('/auth/login',{method:'POST',data:{tenant:slug,email:address,password,code:new TOTP({secret:Secret.fromBase32(inv.setup_key)}).generate()}})
  expect(login,200);return login.cookie
}
const createStore=async(cookie,name)=>{
  const id=expect(await call('/stores',{method:'POST',cookie,data:{name,address:'東京都',business_type:'接客飲食',responsible:'担当者',timezone:'Asia/Tokyo',cutoff:'06:00'}}),201).id
  const t=expect(await call('/session',{cookie}),200).tenant.id
  await tx(pool,async db=>{await scope(db,t,id);await db.query('UPDATE store SET google_calendar_enabled=true,interviews_enabled=true WHERE id=$1',[id])})
  return id
}
const scopedRead=(sql,args=[])=>tx(pool,async db=>{await scope(db,tenant,store);return db.query(sql,args)})
before(async()=>{
  const probe=createServer().listen(0,'127.0.0.1')
  await new Promise(r=>probe.once('listening',r));const port=probe.address().port;await new Promise(r=>probe.close(r))
  dir=await mkdtemp(join(tmpdir(),'npl-calendar-request-'))
  pg=new EmbeddedPostgres({databaseDir:join(dir,'db'),user:'night_owner',password:'owner-test',port,persistent:true,authMethod:'scram-sha-256',initdbFlags:['--locale=C','--encoding=UTF8'],postgresFlags:['-h','127.0.0.1','-c','unix_socket_directories='],onLog:()=>{}})
  await pg.initialise();await pg.start()
  owner=poolFor('postgresql://night_owner:owner-test@127.0.0.1:'+port+'/postgres')
  await owner.query("CREATE ROLE night_app LOGIN NOBYPASSRLS PASSWORD 'app-test'")
  pool=poolFor('postgresql://night_app:app-test@127.0.0.1:'+port+'/postgres');await migrate(owner,'night_app')
  server=createApp(pool,cfg,undefined,google).listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));base='http://127.0.0.1:'+server.address().port
  admin=await access('calendar-request','admin@example.test')
  tenant=expect(await call('/session',{cookie:admin}),200).tenant.id
  store=await createStore(admin,'店舗A');store2=await createStore(admin,'店舗B')
  foreign=await access('other-calendar','other-admin@example.test');foreignStore=await createStore(foreign,'別法人')
})
after(async()=>{if(server)await new Promise(r=>server.close(r));await Promise.allSettled([pool?.end(),owner?.end()]);if(pg)await pg.stop();if(dir)await rm(dir,{recursive:true,force:true})})

test('管理者だけが対象店舗の24時間リンクを発行し、指定された相手のGoogle認証を要求する',async()=>{
  expect(await issue(store,false,null),401)
  expect(await issue(foreignStore),404)
  const r=expect(await issue(),201),raw=tokenOf(r)
  assert.equal(r.status,'waiting');assert.equal(new URL(r.url).pathname,'/calendar-connect/')
  assert.ok(Math.abs(Date.parse(r.expires_at)-Date.now()-86400000)<5000)
  assert.equal((await overview()).calendar_request.url,r.url)
  assert.equal((await overview(store2)).calendar_request,null)
  const info=expect(await publicPost('info',{token:raw}),200)
  assert.equal(info.store_name,'店舗A');assert.equal(info.account_hint,'s***@example.test')
  assert.ok(!JSON.stringify(info).includes(expected))
  const page=await fetch(base+'/calendar-connect/');assert.equal(page.status,200);assert.match(await page.text(),/店舗責任者専用/)
  const first=await start(raw)
  expect(await publicPost('return',{state:first.state,code:'valid-account'}),410)
  expect(await callback(first,'wrong-account'),422)
  assert.equal((await overview()).google.connected,false)
  expect(await callback(first),410)
  const second=await start(raw)
  expect(await callback(second,'missing-scope'),422)
  assert.equal((await overview()).google.connected,false)
})

test('書き込みを希望する依頼は権限を確認してから保存し、一度だけ完了できる',async()=>{
  const old=(await overview()).calendar_request
  const r=expect(await issue(store,true),201),raw=tokenOf(r)
  expect(await publicPost('info',{token:tokenOf(old)}),410)
  const session=await start(raw),list=expect(await callback(session),200)
  assert.deepEqual(list.calendars.map(c=>c.id),[expected,group])
  assert.equal(list.want_write,true);assert.equal(list.account,service)
  assert.doesNotMatch(JSON.stringify(list),/fixture-refresh|fixture-access/)
  expect(await publicPost('picker',{},session.cookie),200)
  expect(await call('/session',{cookie:session.cookie}),401)
  const choice=list.calendars.find(c=>c.id===group).choice
  expect(await publicPost('complete',{choice},session.cookie),422)
  assert.equal((await overview()).google.connected,false)
  writer=true;failBusy=true
  expect(await publicPost('complete',{choice},session.cookie),503)
  assert.equal((await overview()).google.connected,false)
  failBusy=false
  expect(await publicPost('complete',{choice},session.cookie),200)
  const state=await overview();assert.equal(state.google.calendar_id,group);assert.equal(state.google_write_granted,true)
  assert.equal(state.calendar_request.status,'completed');assert.equal(state.calendar_request.url,null)
  expect(await publicPost('info',{token:raw}),410)
  expect(await publicPost('complete',{choice},session.cookie),410)
  const db=await scopedRead('SELECT token_box,pending_box,verifier_box FROM calendar_link_request')
  assert.deepEqual(db.rows[0],{token_box:null,pending_box:null,verifier_box:null})
  await tx(pool,async db=>{await scope(db,tenant,store);const now=new Date();const busy=await googleBusy(db,google,store,{starts_at:now,ends_at:new Date(+now+3600000)});assert.equal(busy.length,1);assert.equal(+busy[0].starts_at,+now)})
})

test('既存接続を保ったまま取消・再発行・期限切れを処理し、同じカレンダーの複数店舗利用を拒否する',async()=>{
  const issued=expect(await issue(store2),201),session=await start(tokenOf(issued))
  const list=expect(await callback(session),200)
  const choice=list.calendars.find(c=>c.id===group).choice
  expect(await publicPost('complete',{choice},session.cookie),409)
  assert.equal((await overview(store2)).google.connected,false)
  expect(await publicPost('complete',{choice:list.calendars.find(c=>c.id===expected).choice},session.cookie),200)
  assert.equal((await overview(store2)).google.calendar_id,expected)
  const next=expect(await issue(),201);assert.equal(next.want_write,true,'既存の書き込み権限を維持する')
  const attempt=await start(tokenOf(next))
  expect(await callback(attempt),200)
  expect(await call(root(store)+'/google/request',{method:'DELETE',cookie:admin,data:{}}),200)
  expect(await publicPost('complete',{choice:1},attempt.cookie),410)
  assert.equal((await overview()).google.calendar_id,group)
  const expired=expect(await issue(),201),raw=tokenOf(expired),expSession=await start(raw)
  expect(await callback(expSession),200)
  await scopedRead("UPDATE calendar_link_request SET expires_at=now()-interval '1 second' WHERE store_id=$1",[store])
  await scopedRead("UPDATE calendar_link_request_route SET expires_at=now()-interval '1 second' WHERE store_id=$1",[store])
  await expireCalendarRequests(pool)
  expect(await publicPost('info',{token:raw}),410)
  assert.equal((await overview()).calendar_request.status,'expired')
  assert.equal((await overview()).google.calendar_id,group)
})

test('依頼発行後に管理会社の連携設定が変わった場合、外部画面から上書きしない',async()=>{
  const issued=expect(await issue(),201),session=await start(tokenOf(issued))
  const list=expect(await callback(session),200)
  await scopedRead('UPDATE interview_shared_calendar SET linked_at=clock_timestamp() WHERE store_id=$1',[store])
  expect(await publicPost('complete',{choice:list.calendars.find(c=>c.id===group).choice},session.cookie),409)
  assert.equal((await overview()).google.calendar_id,group)
})
