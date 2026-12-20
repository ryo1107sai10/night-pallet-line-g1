import assert from 'node:assert/strict'
import {test,before,after} from 'node:test'
import {randomBytes,randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import express from 'express'
import EmbeddedPostgres from 'embedded-postgres'
import {OAuth2Client} from 'google-auth-library'
import {calendar} from 'googleapis/build/src/apis/calendar/index.js'
import {Secret,TOTP} from 'otpauth'
import {previousCode} from './helpers/totp.mjs'
import {createApp} from '../dist/app.js'
import {poolFor,scope,tx} from '../dist/core.js'
import {bootstrap,migrate} from '../dist/setup.js'
import {GoogleEventsOAuth,eventOAuthScopes} from '../dist/google-events-oauth.js'
import {LineAPI} from '../dist/line.js'
import {queueGoogleSync,runGoogleSync} from '../dist/interview-hosts.js'
import {InterviewGoogle,calendarRecord,googleBusy} from '../dist/interview-availability.js'

const origin='https://example.test',cfg={origin,master:randomBytes(32),external:true}
const email='owner@example.test',password='Synthetic-local-password-2026!'
const key=randomBytes(32),refresh='synthetic-refresh-token',access='synthetic-access-token'
const mock=express(),events=new Map(),calls=[]
let refreshes=0,revocations=0,invalidGrant=false,rejectBusy=false,rejectEventWrite=false,primary=email
mock.use(express.json());mock.use(express.urlencoded({extended:false}))
mock.post('/token',(req,res)=>{
  if(req.body.grant_type==='refresh_token'){
    refreshes++;assert.equal(req.body.refresh_token,refresh)
    if(invalidGrant)return res.status(400).json({error:'invalid_grant'})
    return res.json({access_token:access,expires_in:3600,token_type:'Bearer'})
  }
  assert.equal(req.body.grant_type,'authorization_code')
  assert.match(req.body.code_verifier,/^[A-Za-z0-9_-]{43}$/)
  const scopes=req.body.code==='missing-scope'?eventOAuthScopes.slice(1):eventOAuthScopes
  res.json({access_token:access,refresh_token:refresh,expires_in:3600,scope:scopes.join(' '),token_type:'Bearer'})
})
mock.post('/revoke',(req,res)=>{const token=req.query.token??req.body?.token;assert.equal(token,refresh);revocations++;res.json({})})
mock.use('/calendar/v3',(req,res,next)=>{
  assert.equal(req.get('Authorization'),'Bearer '+access);calls.push([req.method,req.path])
  if(rejectEventWrite&&['POST','PATCH','DELETE'].includes(req.method)&&req.path.startsWith('/calendars/primary/events'))
    return res.status(401).json({error:{message:'revoked'}})
  next()
})
mock.get('/calendar/v3/users/me/calendarList/primary',(_req,res)=>res.json({id:primary,summary:'架空店舗カレンダー',primary:true,accessRole:'owner'}))
mock.post('/calendar/v3/freeBusy',(req,res)=>{
  assert.deepEqual(req.body.items,[{id:'primary'}])
  if(rejectBusy)return res.status(401).json({error:{message:'revoked'}})
  res.json({calendars:{[primary]:{busy:[{start:req.body.timeMin,end:new Date(Date.parse(req.body.timeMin)+1800000).toISOString()}]}}})
})
mock.get('/calendar/v3/calendars/primary/events',(_req,res)=>res.json({items:[...events.values()]}))
mock.post('/calendar/v3/calendars/primary/events',(req,res)=>{if(events.has(req.body.id))return res.status(409).json({error:{message:'already exists'}});events.set(req.body.id,req.body);res.json(req.body)})
mock.patch('/calendar/v3/calendars/primary/events/:id',(req,res)=>{if(!events.has(req.params.id))return res.status(404).json({error:{message:'not found'}});const event={id:req.params.id,...req.body};events.set(req.params.id,event);res.json(event)})
mock.delete('/calendar/v3/calendars/primary/events/:id',(req,res)=>{if(!events.delete(req.params.id))return res.status(404).json({error:{message:'not found'}});res.status(204).end()})
let googleMock,baseMock,pg,owner,pool,server,base,dir,admin,tenant,store,other,google,sdk,appointmentChannel
const call=async(path,{method='GET',cookie=admin,data}={})=>{
  const r=await fetch(base+'/api/v1'+path,{method,headers:{Origin:origin,...(cookie?{Cookie:cookie}:{}),...(data===undefined?{}:{'Content-Type':'application/json','Idempotency-Key':randomUUID()})},body:data===undefined?undefined:JSON.stringify(data)})
  return {status:r.status,data:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0]}
}
const expect=(r,status)=>{assert.equal(r.status,status,JSON.stringify(r.data));return r.data}
const root=id=>'/stores/'+id+'/interviews/availability'
const start=async id=>{
 const result=expect(await call(root(id)+'/google/events',{method:'POST',data:{}}),200)
 const url=new URL(result.url)
 assert.equal(url.origin,'https://accounts.google.com')
 assert.equal(url.searchParams.get('access_type'),'offline')
 assert.equal(url.searchParams.get('prompt'),'consent')
 assert.deepEqual(url.searchParams.get('scope').split(' '),eventOAuthScopes)
 assert.ok(url.searchParams.get('scope').split(' ').includes('https://www.googleapis.com/auth/calendar.events.owned'))
 assert.ok(!url.searchParams.get('scope').split(' ').includes('https://www.googleapis.com/auth/calendar.events'))
 assert.equal(url.searchParams.get('code_challenge_method'),'S256')
 return url.searchParams.get('state').split('.')[1]
}
const complete=(id,state,code='valid')=>call(root(id)+'/google/complete',{method:'POST',data:{state,code}})
const readCredential=id=>tx(pool,async db=>{await scope(db,tenant,id);return calendarRecord(db,id)})
before(async()=>{
 googleMock=mock.listen(0,'127.0.0.1');await new Promise(r=>googleMock.once('listening',r));baseMock='http://127.0.0.1:'+googleMock.address().port
 sdk=new GoogleEventsOAuth(cfg,{clientId:'fixture-client',secret:'fixture-secret',redirectUri:origin+'/interview/google-return.html',key,enabled:true},{
   client:options=>new OAuth2Client({clientId:options.clientId,clientSecret:options.secret,redirectUri:options.redirectUri,endpoints:{oauth2TokenUrl:baseMock+'/token',oauth2RevokeUrl:baseMock+'/revoke'}}),
   calendar:client=>calendar({version:'v3',auth:client,rootUrl:baseMock+'/'})
 })
 google=new InterviewGoogle(cfg,{clientId:'fixture-client',secret:'fixture-secret'},async()=>{throw new Error('Legacy/service account must not be called')},[],undefined,false,sdk)
 const probe=createServer().listen(0,'127.0.0.1');await new Promise(r=>probe.once('listening',r));const port=probe.address().port;await new Promise(r=>probe.close(r))
 dir=await mkdtemp(join(tmpdir(),'npl-google-events-oauth-'))
 pg=new EmbeddedPostgres({databaseDir:join(dir,'db'),user:'night_owner',password:'owner-test',port,persistent:true,authMethod:'scram-sha-256',initdbFlags:['--locale=C','--encoding=UTF8'],postgresFlags:['-h','127.0.0.1','-c','unix_socket_directories='],onLog:()=>{}})
 await pg.initialise();await pg.start()
 owner=poolFor('postgresql://night_owner:owner-test@127.0.0.1:'+port+'/postgres')
 await owner.query("CREATE ROLE night_app LOGIN NOBYPASSRLS PASSWORD 'app-test'")
 pool=poolFor('postgresql://night_app:app-test@127.0.0.1:'+port+'/postgres');await migrate(owner,'night_app')
 const line=new LineAPI(async url=>{
   const path=new URL(url).pathname
   if(path==='/v2/oauth/verify')return Response.json({client_id:'1234567890'})
   if(path==='/v2/bot/info')return Response.json({userId:'U'+'1'.repeat(32),basicId:'@oauthfixture'})
   throw new Error('Unexpected mocked LINE call')
 })
 server=createApp(pool,cfg,line,google).listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));base='http://127.0.0.1:'+server.address().port
 const inv=await bootstrap(owner,cfg,{slug:'events-oauth',name:'架空法人',email:'manager@example.test'})
 expect(await call('/auth/activate',{method:'POST',cookie:null,data:{invite:inv.invite_code,password,code:await previousCode(inv.setup_key)}}),200)
 const login=await call('/auth/login',{method:'POST',cookie:null,data:{tenant:'events-oauth',email:'manager@example.test',password,code:new TOTP({secret:Secret.fromBase32(inv.setup_key)}).generate()}})
 expect(login,200);admin=login.cookie;tenant=expect(await call('/session'),200).tenant.id
 const create=async name=>{
  const id=expect(await call('/stores',{method:'POST',data:{name,address:'東京都',business_type:'接客飲食',responsible:'担当者',timezone:'Asia/Tokyo',cutoff:'06:00'}}),201).id
  await tx(pool,async db=>{await scope(db,tenant,id);await db.query('UPDATE store SET google_calendar_enabled=true,interviews_enabled=true WHERE id=$1',[id])})
  return id
 }
 store=await create('店舗A');other=await create('店舗B')
})
after(async()=>{if(server)await new Promise(r=>server.close(r));if(googleMock)await new Promise(r=>googleMock.close(r));await Promise.allSettled([pool?.end(),owner?.end()]);if(pg)await pg.stop();if(dir)await rm(dir,{recursive:true,force:true})})

test('SDKのOAuth認証コード・state・PKCE・権限検証、暗号化保存、メインカレンダーの分離',async()=>{
 expect(await call(root(store)+'/google/events',{method:'POST',cookie:null,data:{}}),401)
 let state=await start(store)
 expect(await complete(store,'A'.repeat(43)),409)
 expect(await complete(store,state,'missing-scope'),422)
 assert.equal(await readCredential(store),undefined)
 state=await start(store)
 expect(await complete(store,state),200)
 assert.equal((await readCredential(store)).calendar_id,email)
 const credential=await readCredential(store)
 assert.equal(credential.oauth_events,true);assert.equal(credential.write_granted,true);assert.ok(credential.linked_by)
 assert.doesNotMatch(credential.refresh_box,/synthetic-refresh/)
 const info=expect(await call(root(store)),200)
 assert.equal(info.google_write_granted,true);assert.equal(info.events_oauth,true)
 assert.doesNotMatch(JSON.stringify(info),/synthetic-refresh|synthetic-access/)
 expect(await complete(store,state),409)
 const otherState=await start(other)
 expect(await complete(other,otherState),409)
 assert.equal(await readCredential(other),undefined)
})

test('実googleapis SDKを模擬Google APIにつなぎ、保存されたrefresh_tokenで予定作成→一覧→変更→削除',async()=>{
 const c=await readCredential(store),before=refreshes
 const range={starts_at:new Date(Date.now()+3600000),ends_at:new Date(Date.now()+5400000)}
 const id='test'+randomUUID().replaceAll('-','')
 await google.updateEvent(c,c.calendar_id,id,range,'OAuth SDK 検証')
 assert.ok(events.has(id))
 assert.equal(events.get(id).visibility,'private')
 assert.equal(await sdk.listEvents(c,new Date(),new Date(Date.now()+86400000)).then(v=>v.length),1)
 const changed={starts_at:new Date(+range.starts_at+1800000),ends_at:new Date(+range.ends_at+1800000)}
 await google.updateEvent(c,c.calendar_id,id,changed,'変更確認')
 assert.equal(events.get(id).start.dateTime,changed.starts_at.toISOString())
 await google.updateEvent(c,c.calendar_id,id,null)
 assert.equal(events.size,0)
 await google.updateEvent(c,c.calendar_id,id,null)
 assert.ok(refreshes>=before)
 assert.ok(calls.some(([method,path])=>method==='POST'&&path==='/calendars/primary/events'))
 assert.ok(calls.some(([method,path])=>method==='PATCH'&&path.startsWith('/calendars/primary/events/')))
 assert.ok(calls.some(([method,path])=>method==='DELETE'&&path.startsWith('/calendars/primary/events/')))
 await tx(pool,async db=>{await scope(db,tenant,store);const now=new Date();assert.equal((await googleBusy(db,google,store,{starts_at:now,ends_at:new Date(+now+3600000)})).length,1)})
})

test('既存面談の同期ワーカーでもOAuthで予約登録・日時変更・キャンセルを反映',async()=>{
 const channel=appointmentChannel=expect(await call('/stores/'+store+'/connections',{method:'POST',data:{owner_name:'架空法人',provider_id:'provider',account_type:'unverified',management_authority:'検証用',channel_secret:'a'.repeat(32),token_type:'console',label:'採用OA',purpose:'recruitment',messaging_id:'1234567890',access_token:'test-channel-token'}}),201).id
 const booking=randomUUID(),slot=randomUUID(),start=new Date(Date.now()+86400000),end=new Date(+start+1800000)
 const scoped=fn=>tx(pool,async db=>{await scope(db,tenant,store);return fn(db)})
 const route=(await pool.query('SELECT * FROM channel_route WHERE id=$1',[channel])).rows[0]
 await scoped(async db=>{
  await db.query(`INSERT INTO interview_slot(id,tenant_id,store_id,channel_id,starts_at,ends_at,method,instructions,published) VALUES($1,$2,$3,$4,$5,$6,'onsite','検証会場',true)`,[slot,tenant,store,channel,start,end])
  await db.query(`INSERT INTO interview_booking(id,tenant_id,store_id,channel_id,applicant_key,slot_id,applicant_name,status) VALUES($1,$2,$3,$4,'fixture',$5,'架空応募者','confirmed')`,[booking,tenant,store,channel,slot])
  await queueGoogleSync(db,store,booking)
 })
 await runGoogleSync(pool,google,route)
 const id='night'+booking.replaceAll('-','')
 assert.equal(events.get(id).start.dateTime,start.toISOString())
 const later=new Date(+start+3600000)
 await scoped(async db=>{
  await db.query('UPDATE interview_slot SET starts_at=$2,ends_at=$3 WHERE id=$1',[slot,later,new Date(+later+1800000)])
  await db.query('UPDATE interview_booking SET revision=revision+1 WHERE id=$1',[booking])
  await queueGoogleSync(db,store,booking)
 })
 await runGoogleSync(pool,google,route)
 assert.equal(events.get(id).start.dateTime,later.toISOString())
 await scoped(async db=>{
  await db.query("UPDATE interview_booking SET status='cancelled',revision=revision+1 WHERE id=$1",[booking])
  await queueGoogleSync(db,store,booking)
 })
 await runGoogleSync(pool,google,route)
 assert.equal(events.has(id),false)
 assert.equal((await scoped(db=>db.query('SELECT status FROM interview_google_sync WHERE booking_id=$1',[booking]))).rows[0].status,'synced')
})

test('Google OAuth失効時も管理画面と履歴を開ける・応募者の新規予約だけを安全に止める',async()=>{
 const interview='/stores/'+store+'/interviews'
 const date=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(Date.now()+2*86400000))
 const starts=new Date(date+'T18:00:00+09:00'),end=new Date(+starts+1800000)
 await tx(pool,async db=>{await scope(db,tenant,store);await db.query('UPDATE store SET guest_interviews_enabled=true WHERE id=$1',[store])})
 const slot=expect(await call(interview+'/slots',{method:'POST',data:{channel:appointmentChannel,starts_at:starts.toISOString(),ends_at:end.toISOString(),instructions:'検証用',published:true}}),201)
 const guest='/guest-interview/'+appointmentChannel
 const session=await call(guest+'/session',{method:'POST',cookie:null,data:{}});expect(session,201)
 rejectBusy=true;invalidGrant=true
 try{
  const overview=expect(await call(interview+'?week='+date),200)
  assert.equal(overview.week.google_status,'unavailable')
  assert.equal(overview.slots.find(s=>s.id===slot.id).google_status,'google_unavailable')
  assert.ok((await readCredential(store)).reconnect_required_at)
  const status=expect(await call(root(store)),200)
  assert.equal(status.google.connected,false);assert.equal(status.google_reconnect_required,true)
  expect(await call(interview+'/history'),200)
  const calendar=expect(await call(guest+'/calendar?start='+date,{cookie:session.cookie}),200)
  assert.equal(calendar.availability_warning,true);assert.equal(calendar.slots.find(s=>s.id===slot.id).available,false)
  expect(await call(guest+'/bookings',{method:'POST',cookie:session.cookie,data:{slot:slot.id,name:'架空応募者',email:'test@example.test'}}),503)
 }finally{rejectBusy=false;invalidGrant=false}
 // A real reauthorization clears the stored marker and restores the read path.
 const state=await start(store);expect(await complete(store,state),200)
 assert.equal((await readCredential(store)).reconnect_required_at,null)
 assert.equal(expect(await call(interview+'?week='+date),200).week.google_status,'verified')
})

test('失効中の同期を待機し、同じカレンダーの再認可で最新予約の作成・変更・取消を復旧する',async()=>{
 const channel=appointmentChannel,route=(await pool.query('SELECT * FROM channel_route WHERE id=$1',[channel])).rows[0]
 const scoped=fn=>tx(pool,async db=>{await scope(db,tenant,store);return fn(db)})
 const fixtures=Array.from({length:2},(_,i)=>({booking:randomUUID(),slot:randomUUID(),start:new Date(Date.now()+(i+3)*86400000)}))
 const id=f=>'night'+f.booking.replaceAll('-','')
 await scoped(async db=>{
  for(const f of fixtures){
   await db.query(`INSERT INTO interview_slot(id,tenant_id,store_id,channel_id,starts_at,ends_at,method,instructions,published)
    VALUES($1,$2,$3,$4,$5,$6,'onsite','検証会場',true)`,[f.slot,tenant,store,channel,f.start,new Date(+f.start+1800000)])
   await db.query(`INSERT INTO interview_booking(id,tenant_id,store_id,channel_id,applicant_key,slot_id,applicant_name,status)
    VALUES($1,$2,$3,$4,$5,$6,'架空応募者','confirmed')`,[f.booking,tenant,store,channel,f.booking,f.slot])
   await queueGoogleSync(db,store,f.booking)
  }
 })
 const jobs=()=>scoped(async db=>(await db.query('SELECT booking_id,status,attempts FROM interview_google_sync WHERE booking_id=ANY($1::uuid[]) ORDER BY booking_id',[fixtures.map(f=>f.booking)])).rows)
 rejectEventWrite=true;invalidGrant=true
 try{
  await runGoogleSync(pool,google,route)
  const stopped=await jobs()
  assert.equal(stopped.filter(j=>j.status==='failed').length,1)
  assert.equal(stopped.filter(j=>j.status==='queued'&&j.attempts===0).length,1)
  assert.ok((await readCredential(store)).reconnect_required_at)
  const n=calls.length
  for(let i=0;i<3;i++)await runGoogleSync(pool,google,route)
  assert.deepEqual(await jobs(),stopped)
  assert.equal(calls.length,n,'失効中は外部APIの呼出しも試行回数の消費も行わない')
 }finally{rejectEventWrite=false;invalidGrant=false}
 // The normal reconnect route resets failed jobs, and the same booking IDs
 // are used to synchronize the most recent changes once authorization returns.
 const state=await start(store);expect(await complete(store,state),200)
 assert.equal((await readCredential(store)).reconnect_required_at,null)
 assert.ok((await jobs()).every(j=>j.status==='queued'&&j.attempts===0))
 for(let i=0;i<2;i++)await runGoogleSync(pool,google,route)
 for(const f of fixtures){
  assert.equal(events.get(id(f)).start.dateTime,f.start.toISOString())
  const moved=new Date(+f.start+3600000)
  await scoped(async db=>{
   await db.query('UPDATE interview_slot SET starts_at=$2,ends_at=$3 WHERE id=$1',[f.slot,moved,new Date(+moved+1800000)])
   await db.query('UPDATE interview_booking SET revision=revision+1 WHERE id=$1',[f.booking])
   await queueGoogleSync(db,store,f.booking)
  })
  await runGoogleSync(pool,google,route)
  assert.equal(events.get(id(f)).start.dateTime,moved.toISOString())
  await scoped(async db=>{
   await db.query("UPDATE interview_booking SET status='cancelled',revision=revision+1 WHERE id=$1",[f.booking])
   await queueGoogleSync(db,store,f.booking)
  })
  await runGoogleSync(pool,google,route)
  assert.equal(events.has(id(f)),false)
 }
 assert.ok((await jobs()).every(j=>j.status==='synced'))
 assert.equal(await readCredential(other),undefined)
})

test('新規セッションでの自動トークン更新・invalid_grant・取消と削除',async()=>{
 // Fresh SDK instance has only the persisted encrypted refresh token, just like a restarted worker.
 const freshSdk=new GoogleEventsOAuth(cfg,{clientId:'fixture-client',secret:'fixture-secret',redirectUri:origin+'/interview/google-return.html',key,enabled:true},{
  client:o=>new OAuth2Client({clientId:o.clientId,clientSecret:o.secret,redirectUri:o.redirectUri,endpoints:{oauth2TokenUrl:baseMock+'/token',oauth2RevokeUrl:baseMock+'/revoke'}}),
  calendar:c=>calendar({version:'v3',auth:c,rootUrl:baseMock+'/'})
 })
 const c=await readCredential(store),n=refreshes
 await freshSdk.listEvents(c,new Date(),new Date(Date.now()+3600000))
 assert.ok(refreshes>n,'新しいワーカーでもrefresh_tokenで取得できる')
 invalidGrant=true
 const failedSdk=new GoogleEventsOAuth(cfg,{clientId:'fixture-client',secret:'fixture-secret',redirectUri:origin+'/interview/google-return.html',key,enabled:true},{
  client:o=>new OAuth2Client({clientId:o.clientId,clientSecret:o.secret,redirectUri:o.redirectUri,endpoints:{oauth2TokenUrl:baseMock+'/token'}}),
  calendar:c=>calendar({version:'v3',auth:c,rootUrl:baseMock+'/'})
 })
 await assert.rejects(failedSdk.listEvents(c,new Date(),new Date(Date.now()+3600000)),{code:'GOOGLE_RECONNECT_REQUIRED'})
 invalidGrant=false
 expect(await call(root(store)+'/google',{method:'DELETE',data:{}}),200)
 assert.equal(revocations,1)
 assert.equal(await readCredential(store),undefined)
 assert.equal(expect(await call(root(store)),200).google.connected,false)
})

test('外部依頼リンクの本人確認・Google同意だけで予定登録を許可（共有設定なし）',async()=>{
 const issued=expect(await call(root(store)+'/google/request',{method:'POST',data:{email,want_write:true}}),201)
 assert.equal(issued.oauth_events,true)
 const token=new URL(issued.url).hash.slice(1)
 const startRequest=async()=>{
  const r=await call('/calendar-connect/start',{method:'POST',cookie:null,data:{token}})
  const data=expect(r,200);const url=new URL(data.url)
  assert.equal(url.searchParams.get('scope').split(' ')[0],eventOAuthScopes[0])
  return {state:url.searchParams.get('state').split('.')[1],cookie:r.cookie}
 }
 let request=await startRequest();primary='wrong@example.test'
 expect(await call('/calendar-connect/return',{method:'POST',cookie:request.cookie,data:{state:request.state,code:'valid'}}),422)
 primary=email
 request=await startRequest()
 const list=expect(await call('/calendar-connect/return',{method:'POST',cookie:request.cookie,data:{state:request.state,code:'valid'}}),200)
 assert.equal(list.oauth_events,true);assert.equal(list.calendars.length,1)
 expect(await call('/calendar-connect/complete',{method:'POST',cookie:request.cookie,data:{choice:list.calendars[0].choice}}),200)
 assert.equal((await readCredential(store)).oauth_events,true)
 assert.equal(expect(await call(root(store)),200).calendar_request.status,'completed')
 expect(await call('/calendar-connect/info',{method:'POST',cookie:null,data:{token}}),410)
})
