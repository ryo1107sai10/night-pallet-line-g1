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
import {LineAPI} from '../dist/line.js'
import {InterviewGoogle} from '../dist/interview-availability.js'
import {deriveInterviewHours,shiftDay,scheduleDateTime,schedulePosition,fitsHours} from '../public/interview/hours.mjs'
import {hoursPayload} from '../public/interview/hours-form.mjs'

const origin='https://example.test',cfg={origin,master:randomBytes(32),external:true,automation:false},password='Synthetic-local-password-2026!'
const tz='Asia/Tokyo'
let pg,owner,pool,server,dir,base,admin,tenant,store,other,connection,busy=[]
const line=new LineAPI(async url=>{
 const path=new URL(url).pathname
 if(path==='/v2/oauth/verify')return Response.json({client_id:'1234567890'})
 if(path==='/v2/bot/info')return Response.json({userId:'U'+'1'.repeat(32),basicId:'@hoursfixture'})
 throw Error('Unexpected LINE call')
})
const google=new InterviewGoogle(cfg,{clientId:'fixture-client',secret:'fixture-secret'},async(url,opts)=>{
 if(url==='https://oauth2.googleapis.com/token')return Response.json({access_token:'fixture-access',refresh_token:'fixture-refresh',expires_in:3600})
 if(url==='https://www.googleapis.com/calendar/v3/freeBusy'){
   const id=JSON.parse(opts.body).items[0].id;return Response.json({calendars:{[id]:{busy}}})
 }
 throw Error('Unexpected Google call')
})
const call=async(path,{method='GET',cookie=admin,data}={})=>{
 const r=await fetch(base+'/api/v1'+path,{method,headers:{Origin:origin,...(cookie?{Cookie:cookie}:{}),...(data===undefined?{}:{'Content-Type':'application/json','Idempotency-Key':randomUUID()})},body:data===undefined?undefined:JSON.stringify(data)})
 return {status:r.status,data:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0]}
}
const expect=(r,status)=>{assert.equal(r.status,status,JSON.stringify(r.data));return r.data}
const root=id=>'/stores/'+id+'/interviews'
const overview=id=>call(root(id)).then(r=>expect(r,200))
const patch=(id,data)=>call(root(id)+'/hours',{method:'PATCH',data})
const at=(date,min)=>new Date(scheduleDateTime(date,min)+':00+09:00').toISOString()
const civilToday=()=>new Intl.DateTimeFormat('en-CA',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date())
const weekday=date=>new Date(date+'T00:00:00Z').getUTCDay()
before(async()=>{
 const probe=createServer().listen(0,'127.0.0.1');await new Promise(r=>probe.once('listening',r));const port=probe.address().port;await new Promise(r=>probe.close(r))
 dir=await mkdtemp(join(tmpdir(),'npl-business-hours-'))
 pg=new EmbeddedPostgres({databaseDir:join(dir,'db'),user:'night_owner',password:'owner-test',port,persistent:true,authMethod:'scram-sha-256',initdbFlags:['--locale=C','--encoding=UTF8'],postgresFlags:['-h','127.0.0.1','-c','unix_socket_directories='],onLog:()=>{}})
 await pg.initialise();await pg.start()
 owner=poolFor('postgresql://night_owner:owner-test@127.0.0.1:'+port+'/postgres')
 await owner.query("CREATE ROLE night_app LOGIN NOBYPASSRLS PASSWORD 'app-test'")
 pool=poolFor('postgresql://night_app:app-test@127.0.0.1:'+port+'/postgres');await migrate(owner,'night_app')
 server=createApp(pool,cfg,line,google).listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));base='http://127.0.0.1:'+server.address().port
 const inv=await bootstrap(owner,cfg,{slug:'business-hours',name:'架空法人',email:'manager@example.test'})
 expect(await call('/auth/activate',{method:'POST',cookie:null,data:{invite:inv.invite_code,password,code:await previousCode(inv.setup_key)}}),200)
 const login=await call('/auth/login',{method:'POST',cookie:null,data:{tenant:'business-hours',email:'manager@example.test',password,code:new TOTP({secret:Secret.fromBase32(inv.setup_key)}).generate()}})
 expect(login,200);admin=login.cookie;tenant=expect(await call('/session'),200).tenant.id
 const create=async name=>{
  const id=expect(await call('/stores',{method:'POST',data:{name,address:'東京都',business_type:'接客飲食',responsible:'担当者',timezone:tz,cutoff:'06:00'}}),201).id
  await tx(pool,async db=>{await scope(db,tenant,id);await db.query('UPDATE store SET interviews_enabled=true,google_calendar_enabled=true,guest_interviews_enabled=true WHERE id=$1',[id])})
  return id
 }
 store=await create('店舗A');other=await create('店舗B')
 connection=expect(await call('/stores/'+store+'/connections',{method:'POST',data:{label:'採用LINE',purpose:'recruitment',owner_name:'架空法人',provider_id:'provider',messaging_id:'1234567890',account_type:'unverified',management_authority:'検証用',channel_secret:'a'.repeat(32),access_token:'fixture-channel-token',token_type:'console'}}),201).id
 const auth=expect(await call(root(store)+'/availability/google',{method:'POST',data:{calendar_id:'primary'}}),200)
 const state=new URL(auth.url).searchParams.get('state').split('.')[1]
 expect(await call(root(store)+'/availability/google/complete',{method:'POST',data:{state,code:'fixture-code'}}),200)
})
after(async()=>{if(server)await new Promise(r=>server.close(r));await Promise.allSettled([pool?.end(),owner?.end()]);if(pg)await pg.stop();if(dir)await rm(dir,{recursive:true,force:true})})

test('営業時間と余裕時間から深夜をまたぐ受付時間を算出',()=>{
 assert.deepEqual(deriveInterviewHours({open:1080,close:1440,before:60,after:60}),{start:1020,end:1500})
 assert.deepEqual(deriveInterviewHours({open:1080,close:1560,before:120,after:120}),{start:960,end:1680})
 assert.deepEqual(deriveInterviewHours({open:30,close:420,before:60,after:60}),{start:1410,end:1920})
 assert.deepEqual(deriveInterviewHours({open:0,close:1440,before:120,after:120}),{start:0,end:1440})
 const window={start:1020,end:1680},d='2027-01-01'
 assert.equal(scheduleDateTime(d,1500),'2027-01-02T01:00')
 assert.deepEqual(schedulePosition(at(d,1500),tz,window),{date:d,minutes:1500,seconds:0})
 assert.equal(fitsHours(at(d,1410),at(d,1470),tz,window),true)
 assert.equal(fitsHours(at(d,1650),at(d,1680),tz,window),true)
 assert.equal(fitsHours(at(d,1680),at(d,1710),tz,window),false)
 assert.deepEqual(hoursPayload({hours_mode:'business',business_open:'1080',business_close:'1560',before_open:'60',after_close:'120'},2,true),
  {revision:2,holidays_closed:true,mode:'business',business:{open:1080,close:1560,before:60,after:120}})
})

test('既存店舗の受付時間を勝手に変更せず、店舗ごとに自動・手動設定を保存',async()=>{
 const current=await overview(store)
 assert.deepEqual(current.hours,{start:1080,end:1440,revision:1})
 assert.deepEqual(current.business_hours,{mode:'manual',open:null,close:null,before:60,after:60})
 expect(await patch(store,{mode:'business',business:{open:1080,close:1560},revision:current.hours.revision}),200)
 let changed=await overview(store)
 assert.deepEqual(changed.hours,{start:1020,end:1620,revision:2})
 assert.deepEqual(changed.business_hours,{mode:'business',open:1080,close:1560,before:60,after:60})
 expect(await patch(store,{mode:'business',business:{open:1080,close:1560,before:120,after:120},revision:2}),200)
 changed=await overview(store)
 assert.deepEqual(changed.hours,{start:960,end:1680,revision:3})
 expect(await patch(store,{mode:'business',business:{open:1080,close:120},revision:3}),400)
 expect(await patch(store,{mode:'business',business:{open:1080,close:1560,before:180,after:60},revision:3}),400)
 expect(await patch(store,{mode:'business',business:{open:1080,close:1560},revision:2}),409)
 expect(await patch(other,{start:600,end:1200,revision:1}),200)
 assert.equal((await overview(store)).hours.end,1680)
 assert.equal((await overview(other)).business_hours.mode,'manual')
})

test('一括公開の深夜枠は翌日日時で保存し、Google予定との重複拒否・予約確定・時間外拒否を維持',async()=>{
 const date=shiftDay(civilToday(),2)
 const selection={channel:connection,first_day:date,last_day:date,weekdays:[weekday(date)],start:1500,end:1620,minutes:30,instructions:'架空会場',host_id:null,repeat_forever:false}
 busy=[{start:at(date,1500),end:at(date,1530)}]
 const plan=expect(await call(root(store)+'/slots/batch/preview',{method:'POST',data:selection}),200)
 assert.equal(plan.slots.length,4);assert.equal(plan.slots[0].reason,'google_busy')
 assert.equal(plan.slots[0].starts_at,at(date,1500))
 assert.equal(plan.slots[1].reason,null)
 const published=expect(await call(root(store)+'/slots/batch',{method:'POST',data:{selection,preview:plan.preview}}),201)
 assert.equal(published.published,3)
 const guest='/guest-interview/'+connection
 const session=await call(guest+'/session',{method:'POST',cookie:null,data:{}});expect(session,201)
 const calendar=async start=>expect(await call(guest+'/calendar'+(start?'?start='+start:''),{cookie:session.cookie}),200)
 const page=await calendar(date)
 assert.equal(page.slots.length,3)
 assert.ok(page.slots.every(s=>schedulePosition(s.starts_at,tz,page.hours).date===date))
 // Every accepted slot has an actual next-day timestamp and is displayed
 // only on its reception date, never twice in adjacent weeks.
 const selected=page.slots.find(s=>s.starts_at===at(date,1530))
 assert.ok(selected?.available)
 assert.ok(!(await calendar(shiftDay(date,1))).slots.some(s=>s.id===selected.id))
 // A manual slot overlapping an existing Google event is still guarded at booking.
 const blockedSlot=expect(await call(root(store)+'/slots',{method:'POST',data:{channel:connection,starts_at:at(date,1500),ends_at:at(date,1530),instructions:'架空会場',published:true}}),201)
 const book=id=>call(guest+'/bookings',{method:'POST',cookie:session.cookie,data:{slot:id,name:'動作確認',email:'tester@example.test'}})
 expect(await book(blockedSlot.id),409)
 const booked=expect(await book(selected.id),201)
 assert.equal(booked.starts_at,at(date,1530))
 // Shrinking back to a manual daytime window must not delete the reservation.
 expect(await patch(store,{mode:'manual',start:1080,end:1440,revision:3}),200)
 assert.ok((await calendar(date)).bookings.some(b=>b.id===booked.id&&b.status==='confirmed'))
 assert.equal((await overview(store)).business_hours.before,120)
 expect(await call(root(store)+'/slots',{method:'POST',data:{channel:connection,starts_at:at(date,1620),ends_at:at(date,1650),instructions:'架空会場',published:true}}),422)
 busy=[]
})

test('終了日なしの深夜枠も登録可能で、曜日は受付開始日に一致する',async()=>{
 const state=await overview(store)
 expect(await patch(store,{mode:'business',business:{open:1080,close:1560,before:60,after:60},revision:state.hours.revision}),200)
 const date=shiftDay(civilToday(),8)
 const selection={channel:connection,first_day:date,last_day:shiftDay(date,6),weekdays:[weekday(date)],start:1560,end:1620,minutes:30,instructions:'架空会場',host_id:null,repeat_forever:true}
 const plan=expect(await call(root(store)+'/slots/batch/preview',{method:'POST',data:selection}),200)
 assert.equal(plan.slots.length,2)
 assert.equal(plan.slots[0].starts_at,at(date,1560))
 expect(await call(root(store)+'/slots/batch',{method:'POST',data:{selection,preview:plan.preview}}),201)
 const rule=(await overview(store)).recurring[0]
 assert.equal(rule.start_minute,1560);assert.equal(rule.end_minute,1620);assert.equal(rule.enabled,true)
})

test('祝日受付不可は営業日で判定し、祝日前日の深夜を許可する',async()=>{
 const {japaneseHolidayStatus,storeHolidayStatus}=await import('../dist/japan-holidays.js')
 let holiday
 for(let i=2;i<=90;i++){const candidate=shiftDay(civilToday(),i);if(await japaneseHolidayStatus(candidate)==='holiday'&&await japaneseHolidayStatus(shiftDay(candidate,-1))===null&&await japaneseHolidayStatus(shiftDay(candidate,1))===null){holiday=candidate;break}}
 assert.ok(holiday,'前後が平日の公式祝日')
 const state=await overview(store)
 expect(await patch(store,{mode:'business',business:{open:1080,close:1560},revision:state.hours.revision,holidays_closed:true}),200)
 const day=shiftDay(holiday,-1)
 const create=(date,start,end)=>call(root(store)+'/slots',{method:'POST',data:{channel:connection,starts_at:at(date,start),ends_at:at(date,end),instructions:'祝日営業日検証',published:true}})
 const overnight=expect(await create(day,1410,1470),201)
 expect(await create(day,1470,1500),201)
 // Holiday evening and its spill onto a non-holiday civil date are both closed.
 assert.equal(expect(await create(holiday,1080,1110),422).code,'INTERVIEW_HOLIDAY')
 assert.equal(expect(await create(holiday,1470,1500),422).code,'INTERVIEW_HOLIDAY')
 const guest='/guest-interview/'+connection
 const session=await call(guest+'/session',{method:'POST',cookie:null,data:{}});expect(session,201)
 const calendar=expect(await call(guest+'/calendar?start='+day,{cookie:session.cookie}),200)
 assert.equal(calendar.slots.find(s=>s.id===overnight.id).available,true)
 expect(await call(guest+'/bookings',{method:'POST',cookie:session.cookie,data:{slot:overnight.id,name:'祝日前日検証',email:'holiday-overnight@example.test'}}),201)
 await tx(pool,async db=>{
   await scope(db,tenant,store)
   assert.equal(await storeHolidayStatus(db,store,new Date(at(day,1470)),new Date(at(day,1500))),null)
   assert.equal(await storeHolidayStatus(db,store,new Date(at(holiday,1470)),new Date(at(holiday,1500))),'holiday')
 })
})

test('曜日別設定・定休日・複数時間帯・休憩・深夜を予約枠に反映し既存予約を保持',async()=>{
 const initial=await overview(store),otherBefore=await overview(other)
 const date=shiftDay(civilToday(),21)
 const day=weekday(date),next=weekday(shiftDay(date,1)),rest=weekday(shiftDay(date,2))
 const schedule={days:Array.from({length:7},()=>[]),holiday:{mode:'normal',windows:[]},breaks:[{start:1200,end:1230},{start:1470,end:1500}]}
 schedule.days[day]=[{start:1140,end:1320},{start:1440,end:1590}]
 schedule.days[next]=[{start:960,end:1080}]
 const invalid=structuredClone(schedule);invalid.days[day].push({start:1170,end:1260})
 expect(await patch(store,{mode:'weekly',revision:initial.hours.revision,schedule:invalid}),400)
 expect(await patch(store,{mode:'weekly',revision:initial.hours.revision,schedule}),200)
 const current=await overview(store)
 assert.deepEqual(current.weekly_schedule,schedule)
 assert.deepEqual((await overview(other)).hours,otherBefore.hours)
 assert.equal((await overview(other)).weekly_schedule,null)
 expect(await patch(store,{mode:'weekly',revision:initial.hours.revision,schedule}),409)
 const selection={channel:connection,first_day:date,last_day:shiftDay(date,2),weekdays:[day,next,rest],start:0,end:1440,minutes:30,instructions:'曜日別の仮会場',repeat_forever:false,use_weekly_schedule:true}
 busy=[{start:at(date,1140),end:at(date,1170)}]
 const plan=expect(await call(root(store)+'/slots/batch/preview',{method:'POST',data:selection}),200)
 assert.equal(plan.slots[0].reason,'google_busy')
 const starts=plan.slots.map(s=>s.starts_at)
 assert.deepEqual(starts,[1140,1170,1230,1260,1290,1440,1500,1530,1560].map(m=>at(date,m)).concat([960,990,1020,1050].map(m=>at(shiftDay(date,1),m))))
 expect(await call(root(store)+'/slots/batch',{method:'POST',data:{selection,preview:plan.preview}}),201)
 const add=(d,start,end)=>call(root(store)+'/slots',{method:'POST',data:{channel:connection,starts_at:at(d,start),ends_at:at(d,end),instructions:'休憩確認',published:true}})
 assert.equal(expect(await add(date,1170,1230),422).code,'INTERVIEW_HOURS')
 assert.equal(expect(await add(date,1470,1500),422).code,'INTERVIEW_HOURS')
 assert.equal(expect(await add(shiftDay(date,2),1140,1170),422).code,'INTERVIEW_HOURS')
 const guest='/guest-interview/'+connection
 const session=await call(guest+'/session',{method:'POST',cookie:null,data:{}});expect(session,201)
 const calendar=async start=>expect(await call(guest+'/calendar?start='+start,{cookie:session.cookie}),200)
 const page=await calendar(date)
 assert.equal(page.weekly_hours,true)
 const late=page.slots.find(s=>s.starts_at===at(date,1500))
 assert.equal(late.reception_date,date);assert.equal(late.reception_minute,1500);assert.equal(late.available,true)
 assert.ok(!(await calendar(shiftDay(date,1))).slots.some(s=>s.id===late.id))
 const booked=expect(await call(guest+'/bookings',{method:'POST',cookie:session.cookie,data:{slot:late.id,name:'曜日別検証',email:'weekly@example.test'}}),201)
 // Closing every weekday hides free slots, but already confirmed bookings stay.
 const closed=structuredClone(schedule);closed.days=Array.from({length:7},()=>[])
 expect(await patch(store,{mode:'weekly',revision:current.hours.revision,schedule:closed}),200)
 const after=await calendar(date)
 assert.equal(after.slots.length,0)
 assert.ok(after.bookings.some(b=>b.id===booked.id&&b.status==='confirmed'))
 busy=[]
})

test('祝日の専用時間・休憩・定休日の保存と終了日なしの曜日別生成',async()=>{
 const {japaneseHolidayStatus}=await import('../dist/japan-holidays.js')
 let holiday
 for(let i=2;i<=90;i++){const candidate=shiftDay(civilToday(),i);if(await japaneseHolidayStatus(candidate)==='holiday'){holiday=candidate;break}}
 assert.ok(holiday)
 const initial=await overview(store)
 const schedule={days:Array.from({length:7},()=>[{start:1080,end:1200}]),holiday:{mode:'custom',windows:[{start:840,end:960}]},breaks:[{start:870,end:900}]}
 expect(await patch(store,{mode:'weekly',revision:initial.hours.revision,schedule}),200)
 const selection={channel:connection,first_day:holiday,last_day:holiday,weekdays:[weekday(holiday)],start:0,end:1440,minutes:30,instructions:'祝日確認',repeat_forever:false,use_weekly_schedule:true}
 const plan=expect(await call(root(store)+'/slots/batch/preview',{method:'POST',data:selection}),200)
 assert.deepEqual(plan.slots.map(s=>s.starts_at),[840,900,930].map(m=>at(holiday,m)))
 const normal=shiftDay(holiday,-1)
 const regular=expect(await call(root(store)+'/slots/batch/preview',{method:'POST',data:{...selection,first_day:normal,last_day:normal,weekdays:[weekday(normal)]}}),200)
 if(await japaneseHolidayStatus(normal)!=='holiday')assert.deepEqual(regular.slots.map(s=>s.starts_at),[1080,1110,1140,1170].map(m=>at(normal,m)))
 const rule=(await overview(store)).recurring.find(r=>r.enabled)
 if(rule)expect(await call(root(store)+'/recurring/'+connection+'/stop',{method:'POST',data:{revision:rule.revision}}),200)
 const first=shiftDay(civilToday(),3)
 const repeat={...selection,first_day:first,last_day:shiftDay(first,6),weekdays:[0,1,2,3,4,5,6],repeat_forever:true}
 const preview=expect(await call(root(store)+'/slots/batch/preview',{method:'POST',data:repeat}),200)
 expect(await call(root(store)+'/slots/batch',{method:'POST',data:{selection:repeat,preview:preview.preview}}),201)
 assert.equal((await overview(store)).recurring.find(r=>r.enabled).use_weekly_schedule,true)
 const now=await overview(store)
 expect(await patch(store,{mode:'weekly',revision:now.hours.revision,schedule:{...schedule,holiday:{mode:'closed',windows:[]}}}),200)
 assert.ok((await overview(store)).holidays_closed)
 const blocked=expect(await call(root(store)+'/slots/batch/preview',{method:'POST',data:selection}),200)
 assert.ok(blocked.slots.length>0&&blocked.slots.every(s=>s.reason==='holiday'))
 // Changing weekly settings must also rewind a weekly rule's future generation,
 // without altering a fixed legacy rule or existing reservations.
 const saved=await overview(store)
 const weeklyRule=saved.recurring.find(r=>r.enabled)
 assert.equal(weeklyRule.next_day,first)
 const {maintainInterviewRecurrence}=await import('../dist/interviews.js')
 await maintainInterviewRecurrence(pool,cfg,{id:connection,tenant_id:tenant,store_id:store},google)
 const advanced=(await overview(store)).recurring.find(r=>r.enabled)
 assert.equal(advanced.next_day,shiftDay(first,7))
})

test('曜日別の祝日休業は営業日単位で判定し、既存の継続公開で取りこぼした枠だけ補充する',async()=>{
 const {holidayCatalog,storeHolidayStatus}=await import('../dist/japan-holidays.js')
 const {maintainInterviewRecurrence}=await import('../dist/interviews.js')
 const catalog=await holidayCatalog(pool)
 let holiday
 for(let i=10;i<=14;i++){
  const candidate=shiftDay(civilToday(),i)
  if([shiftDay(candidate,-1),candidate,shiftDay(candidate,1)].every(date=>catalog.status(date)===null)){holiday=candidate;break}
 }
 assert.ok(holiday)
 // Fabricated holiday in the local test database only: exercise the old-policy upgrade.
 const year=holiday.slice(0,4)
 await owner.query('UPDATE night.japan_holiday_catalog SET years=$1 WHERE singleton',[JSON.stringify({...catalog.years,[year]:[...catalog.years[year],holiday].sort()})])
 const previous=shiftDay(holiday,-1)
 const initial=await overview(store)
 if(initial.recurring.find(r=>r.enabled))expect(await call(root(store)+'/recurring/'+connection+'/stop',{method:'POST',data:{revision:initial.recurring.find(r=>r.enabled).revision}}),200)
 const schedule={days:Array.from({length:7},()=>[{start:1080,end:1560}]),holiday:{mode:'closed',windows:[]},breaks:[{start:1500,end:1530}]}
 expect(await patch(store,{mode:'weekly',revision:initial.hours.revision,schedule}),200)
 const selection={channel:connection,first_day:previous,last_day:holiday,weekdays:[weekday(previous),weekday(holiday)],start:0,end:1440,minutes:30,instructions:'営業日祝日検証',repeat_forever:true,use_weekly_schedule:true}
 const plan=expect(await call(root(store)+'/slots/batch/preview',{method:'POST',data:selection}),200)
 assert.equal(plan.slots.find(s=>s.starts_at===at(previous,1440)).reason,null)
 assert.equal(plan.slots.find(s=>s.starts_at===at(previous,1530)).reason,null)
 assert.ok(!plan.slots.some(s=>s.starts_at===at(previous,1500)))
 assert.equal(plan.slots.find(s=>s.starts_at===at(holiday,1440)).reason,'holiday')
 // Emulate only the previous rule/cursor and old skipped slots, without deleting anything.
 await tx(pool,async db=>{
   await scope(db,tenant,store)
   await db.query(`UPDATE interview_recurring_rule SET enabled=true,first_day=$2,next_day=$3,weekdays=$4,
     start_minute=1440,end_minute=1560,minutes=30,use_weekly_schedule=false,instructions='営業日移行確認',
     reception_holiday_version=0,holiday_repair_at=clock_timestamp(),holiday_catalog_revision=$5,
     next_attempt=clock_timestamp()+interval '1 day' WHERE channel_id=$1`,[connection,previous,shiftDay(holiday,1),[weekday(previous),weekday(holiday)],catalog.revision])
   assert.equal(await storeHolidayStatus(db,store,new Date(at(previous,1440)),new Date(at(previous,1470))),null)
   assert.equal(await storeHolidayStatus(db,store,new Date(at(holiday,1440)),new Date(at(holiday,1470))),'holiday')
 })
 const route={id:connection,tenant_id:tenant,store_id:store}
 await maintainInterviewRecurrence(pool,cfg,route,google)
 const repaired=await overview(store)
 assert.ok(repaired.slots.some(s=>s.starts_at===at(previous,1440)&&s.published&&s.holiday_status===null))
 assert.ok(repaired.slots.some(s=>s.starts_at===at(previous,1530)&&s.published&&s.holiday_status===null))
 assert.ok(!repaired.slots.some(s=>s.starts_at===at(holiday,1440)&&s.published))
 await maintainInterviewRecurrence(pool,cfg,route,google)
 const after=await overview(store)
 assert.equal(after.slots.filter(s=>s.starts_at===at(previous,1440)).length,1)
 await owner.query('UPDATE night.japan_holiday_catalog SET years=$1 WHERE singleton',[JSON.stringify(catalog.years)])
})

test('管理用週間取得は月曜から日曜に限定し、深夜枠を営業日へ紐づけて空き状況も返す',async()=>{
 const {mondayOf}=await import('../public/interview/staff-week.mjs')
 const initial=await overview(store)
 const schedule={days:Array.from({length:7},()=>[{start:1080,end:1560}]),holiday:{mode:'normal',windows:[]},breaks:[]}
 expect(await patch(store,{mode:'weekly',revision:initial.hours.revision,schedule}),200)
 const start=mondayOf(shiftDay(civilToday(),42)),sunday=shiftDay(start,6),next=shiftDay(start,7)
 const add=async (d,min)=>expect(await call(root(store)+'/slots',{method:'POST',data:{channel:connection,starts_at:at(d,min),ends_at:at(d,min+30),instructions:'週間表示検証',published:true}}),201)
 const late=await add(sunday,1500),outside=await add(next,1080)
 busy=[{start:at(sunday,1530),end:at(sunday,1560)}]
 const week=expect(await call(root(store)+'?week='+start),200)
 assert.equal(week.week.start,start);assert.equal(week.week.end,sunday)
 assert.equal(week.week.google_status,'verified')
 assert.ok(week.week.google_busy.some(r=>r.starts_at===at(sunday,1530)))
 const selected=week.slots.find(s=>s.id===late.id)
 assert.equal(selected.reception_date,sunday);assert.equal(selected.reception_minute,1500)
 assert.ok(!week.slots.some(s=>s.id===outside.id))
 const following=expect(await call(root(store)+'?week='+next),200)
 assert.ok(following.slots.some(s=>s.id===outside.id))
 assert.ok(!following.slots.some(s=>s.id===late.id))
 const focus=expect(await call(root(store)+'?week=current&focus_slot='+late.id),200)
 assert.equal(focus.week.start,start);assert.ok(focus.slots.some(s=>s.id===late.id))
 assert.ok(!(expect(await call(root(other)+'?week='+start),200)).slots.some(s=>s.id===late.id))
 expect(await call(root(store)+'?week='+shiftDay(civilToday(),200)),422)
 busy=[]
})

test('担当者の予約変更理由・前後日時・取消を監査履歴に保存し店舗間で分離する',async()=>{
 const date=shiftDay(civilToday(),61)
 const make=async(min)=>expect(await call(root(store)+'/slots',{method:'POST',data:{channel:connection,starts_at:at(date,min),ends_at:at(date,min+30),instructions:'変更履歴検証用',published:true}}),201).id
 const first=await make(1080),next=await make(1140),own=await make(1200)
 const guest='/guest-interview/'+connection
 const session=await call(guest+'/session',{method:'POST',cookie:null,data:{}});expect(session,201)
 const booking=expect(await call(guest+'/bookings',{method:'POST',cookie:session.cookie,data:{slot:first,name:'変更履歴 検証',email:'history@example.test'}}),201)
 const change=(id,data,storeId=store,cookie=admin)=>call(root(storeId)+'/bookings/'+id,{method:'PATCH',cookie,data})
 const history=(query='',id=store,cookie=admin)=>call(root(id)+'/history'+query,{cookie})
 const input={action:'reschedule',revision:booking.revision,slot:next,reason:'担当者の予定変更により応募者と調整済み',applicant_notified:true}
 expect(await change(booking.id,{...input,reason:''}),400)
 expect(await change(booking.id,{...input,applicant_notified:false}),400)
 expect(await change(booking.id,input,other),404)
 expect(await change(booking.id,input,store,null),401)
 busy=[{start:at(date,1140),end:at(date,1170)}]
 expect(await change(booking.id,input),409)
 busy=[]
 const before=expect(await history('?booking='+booking.id),200)
 assert.equal(before.items.length,1);assert.equal(before.items[0].source,'applicant_web')
 const changed=expect(await change(booking.id,input),200)
 assert.equal(changed.starts_at,at(date,1140));assert.equal(changed.revision,2)
 expect(await change(booking.id,input),409)
 let entries=expect(await history('?booking='+booking.id),200).items
 assert.equal(entries.length,2);assert.equal(entries[0].operator,'manager@example.test')
 assert.equal(entries[0].reason,input.reason);assert.equal(entries[0].operation,'interview.reschedule')
 assert.equal(entries[0].before.starts_at,at(date,1080));assert.equal(entries[0].after.starts_at,at(date,1140))
 assert.equal(entries[0].applicant_name,'変更履歴 検証')
 const cancelled=expect(await change(booking.id,{action:'cancel',revision:2,reason:'本人から取消希望',applicant_notified:true}),200)
 assert.equal(cancelled.status,'cancelled')
 entries=expect(await history('?booking='+booking.id),200).items
 assert.equal(entries.length,3);assert.equal(entries[0].operation,'interview.cancel');assert.equal(entries[0].after.status,'cancelled')
 assert.ok(expect(await history('?slot='+first),200).items.some(e=>e.operation==='interview.reschedule'))
 assert.ok(expect(await history('?slot='+next),200).items.some(e=>e.operation==='interview.cancel'))
 assert.equal(expect(await history('?booking='+booking.id,other),200).items.length,0)
 expect(await history('',store,null),401)
 const visibility=(data)=>call(root(store)+'/slots/'+own,{method:'PATCH',data})
 expect(await visibility({revision:1,published:false}),400)
 expect(await visibility({revision:1,published:false,reason:'会場の都合'}),200)
 const vis=expect(await history('?slot='+own),200).items[0]
 assert.equal(vis.before.status,'published');assert.equal(vis.after.status,'unpublished')
 assert.equal(vis.operator,'manager@example.test');assert.equal(vis.reason,'会場の都合')
 // No-op is not a second change and stale revisions cannot overwrite.
 expect(await visibility({revision:2,published:false,reason:'変化なし'}),200)
 assert.equal(expect(await history('?slot='+own),200).items.filter(e=>e.operation==='interview.slot.visibility').length,1)
})


test('担当者の同時変更は一件だけ確定し、変更ログも一件だけ記録する',async()=>{
 const date=shiftDay(civilToday(),62)
 const make=async(min)=>expect(await call(root(store)+'/slots',{method:'POST',data:{channel:connection,starts_at:at(date,min),ends_at:at(date,min+30),instructions:'同時変更検証',published:true}}),201).id
 const first=await make(1080),second=await make(1140),third=await make(1200)
 const guest='/guest-interview/'+connection
 const session=await call(guest+'/session',{method:'POST',cookie:null,data:{}});expect(session,201)
 const booking=expect(await call(guest+'/bookings',{method:'POST',cookie:session.cookie,data:{slot:first,name:'同時変更 検証',email:'race@example.test'}}),201)
 const update=(slot,reason)=>call(root(store)+'/bookings/'+booking.id,{method:'PATCH',data:{action:'reschedule',revision:1,slot,reason,applicant_notified:true}})
 const result=await Promise.all([update(second,'担当者Aの変更'),update(third,'担当者Bの変更')])
 assert.deepEqual(result.map(r=>r.status).sort(),[200,409])
 const winner=result.find(r=>r.status===200).data
 const log=expect(await call(root(store)+'/history?booking='+booking.id),200).items
 assert.equal(log.length,2);assert.equal(log[0].after.slot_id,winner.slot_id);assert.equal(log[0].before.slot_id,first)
 assert.equal(log.filter(e=>e.operation==='interview.reschedule').length,1)
 const otherImpact=expect(await call(root(other)+'/availability/blocks',{method:'POST',data:{starts_at:winner.starts_at,ends_at:winner.ends_at,note:'別店舗の検証'}}),201)
 assert.equal(otherImpact.confirmed,0)
 const sameImpact=expect(await call(root(store)+'/availability/blocks',{method:'POST',data:{starts_at:winner.starts_at,ends_at:winner.ends_at,note:'同店舗の検証'}}),201)
 assert.equal(sameImpact.confirmed,1)
})
