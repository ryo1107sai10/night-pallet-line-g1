import assert from 'node:assert/strict'
import {test} from 'node:test'
import {staffWeekModel,mondayOf} from '../public/interview/staff-week.mjs'
import {scheduleDateTime} from '../public/interview/hours.mjs'
const zone='Asia/Tokyo',start='2026-12-28',at=(day,min)=>new Date(scheduleDateTime(day,min)+':00+09:00').toISOString()
const day='2026-12-31',holiday='2027-01-01'
const slot=(id,date,min,length,extra={})=>({id,starts_at:at(date,min),ends_at:at(date,min+length),reception_date:date,reception_minute:min,method:'onsite',published:true,in_hours:true,...extra})
const schedule={days:Array.from({length:7},()=>[{start:1080,end:1560}]),holiday:{mode:'closed',windows:[]},breaks:[{start:1200,end:1230}]};schedule.days[1]=[]
const settings={today:start,timezone:zone,interviews_enabled:true,channels:[{id:'x'}],hours:{start:1080,end:1560},weekly_schedule:schedule,holiday_dates:[holiday],week:{start,earliest:start,latest:'2027-03-01',google_status:'verified',google_busy:[{starts_at:at(day,1230),ends_at:at(day,1260)}],local_blocks:[{starts_at:at(day,1290),ends_at:at(day,1320)}]},slots:[
 slot('booked',day,1080,60,{booking_id:'booking'}),slot('open',day,1140,30),slot('private',day,1260,30,{published:false}),
 slot('late',day,1440,30),slot('blocked',day,1290,60)
]}
const now=Date.parse(at(start,0))
test('管理週間カレンダーは営業日、30分枠、祝日・休憩・Google・予約済みを区別',()=>{
 const m=staffWeekModel(settings,{blocks:[]},now),cell=(d,n)=>m.cells.get(d+'/'+n)
 assert.equal(mondayOf(holiday),start);assert.equal(m.dates.length,7)
 assert.equal(cell(start,1080).kind,'unavailable')
 assert.equal(cell(day,1080).kind,'booked');assert.equal(cell(day,1110).kind,'booked')
 assert.equal(cell(day,1140).kind,'open')
 assert.equal(cell(day,1200).kind,'unavailable')
 assert.equal(cell(day,1230).reason,'Google予定と重複')
 assert.equal(cell(day,1260).kind,'private')
 assert.equal(cell(day,1290).kind,'blocked');assert.equal(cell(day,1320).kind,'blocked')
 assert.equal(cell(day,1440).kind,'open')
 assert.equal(cell(day,1470).kind,'new')
 assert.equal(cell(holiday,1440).kind,'unavailable')
 assert.equal(cell(holiday,1080).kind,'unavailable')
 const unknown=staffWeekModel({...settings,week:{...settings.week,google_status:'unavailable'}},{blocks:[]},now)
 assert.equal(unknown.cells.get(day+'/1470').kind,'unavailable')
 assert.equal(unknown.cells.get(day+'/1080').kind,'booked')
})

test('担当者単位のGoogle重複・確認不可を○にせず、他の担当者の空きと既存予約を維持',()=>{
 const slots=[slot('busy-host',day,1080,30,{google_status:'google_busy'}),slot('unknown-host',day,1110,30,{google_status:'google_unavailable'}),
   slot('disabled-host',day,1140,30,{host_unavailable:true}),slot('free-host',day,1170,30),slot('booked-host',day,1440,30,{booking_id:'b',host_unavailable:true,google_status:'google_unavailable'})]
 const model=staffWeekModel({...settings,slots},{blocks:[]},now)
 const cell=n=>model.cells.get(day+'/'+n)
 assert.equal(cell(1080).reason,'Google予定と重複');assert.equal(cell(1080).kind,'blocked')
 assert.equal(cell(1110).reason,'Googleカレンダー確認不可');assert.equal(cell(1110).kind,'blocked')
 assert.equal(cell(1140).reason,'面談担当者が無効');assert.equal(cell(1140).kind,'blocked')
 assert.equal(cell(1170).kind,'open');assert.equal(cell(1440).kind,'booked')
 const parallel=staffWeekModel({...settings,slots:[...slots,slot('parallel',day,1080,30)]},{blocks:[]},now)
 assert.equal(parallel.cells.get(day+'/1080').kind,'open')
})
