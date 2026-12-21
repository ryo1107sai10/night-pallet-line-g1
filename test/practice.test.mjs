import test from 'node:test'
import assert from 'node:assert/strict'
import {createPractice,hour} from '../public/studio/practice.mjs'
import {starter} from '../public/studio/engine.mjs'
import {intakeTemplate} from '../public/studio/interview-intake-template.mjs'
import {reminderDraft} from '../public/studio/guidance.mjs'
const start=Date.parse('2026-12-20T12:00+09:00')
const catalog={enabled:true,definitions:[
  {active:true,tag_key:'open',label:'面談未予約',add_events:['form_unbooked','interview_cancelled'],remove_events:['interview_booked']},
  {active:true,tag_key:'booked',label:'予約済み',add_events:['interview_booked'],remove_events:['interview_cancelled']},
  {active:false,tag_key:'disabled',add_events:['form']}]}
const settings={...intakeTemplate,ageGate:{maxAge:30,holdMessage:'確認します'}}
const setup={start,store:'検証窓口',intake:settings,catalog}
const game=extra=>createPractice({...setup,...extra})
function apply(g,age='２５さいです！',consent='通知ありで応募'){
  for(const m of ['応募する',consent,'テストさん','駅',age])g.send(m)
}
const messages=g=>g.state.history.filter(x=>x.kind==='shop').map(x=>x.text).join('\n')
const log=g=>g.state.history.map(x=>x.text).join('\n')
function reserve(g,i=7){g.request(g.slots()[i]);g.confirm()}
const next=g=>g.advance(g.next().at)
test('practice: free text, held age, manual retry, closed and invalid age gate',()=>{
  const g=game();apply(g,'今年25歳')
  assert.equal(g.state.stage,'age')
  g.send('25〜29歳');assert.equal(g.state.stage,'review')
  reserve(g);assert.equal(g.state.booking,null)
  g.retry();g.send('３１サイ');assert.equal(g.state.stage,'hold')
  assert.match(messages(g),/確認します/);assert.equal(g.canBook(),false)
  const edge=game();apply(edge,'３０才');assert(edge.canBook())
  const invalid=game({intake:{...settings,ageGate:{minAge:33,maxAge:30,holdMessage:'保留'}}})
  apply(invalid);assert(!invalid.canBook())
})
test('practice: no mutations to draft, category definitions, other runs or default applicant',()=>{
  const draft=structuredClone(setup),before=structuredClone(draft)
  const a=createPractice(draft),b=createPractice(draft)
  apply(a);assert.deepEqual([...a.state.tags],['open'])
  reserve(a);assert.deepEqual([...a.state.tags],['booked'])
  assert.equal(a.label('booked'),'予約済み')
  a.request(null);a.confirm();assert.deepEqual([...a.state.tags],['open'])
  assert.deepEqual(draft,before)
  assert.deepEqual(b.state,createPractice(before).state)
  const noTags=game({catalog:{...catalog,enabled:false}});apply(noTags);reserve(noTags)
  assert.equal(noTags.state.tags.size,0)
})
test('practice: only talk confirmation commits, stale date and duplicate confirmation rejected',()=>{
  const g=game();apply(g)
  g.request(start-hour);assert.equal(g.state.pending,null)
  g.request(g.slots()[7]);assert(!g.state.booking);g.dismiss();assert(!g.state.booking)
  reserve(g);const first=g.state.booking
  const n=g.state.history.length;g.confirm();assert.equal(g.state.history.length,n)
  g.request(null);g.dismiss();assert.equal(g.state.booking,first)
  assert(!g.slots().includes(first))
  g.request(g.slots()[2]);g.block();g.confirm();assert.equal(g.state.booking,first)
})
test('practice: reschedule replaces reminders, OK works, cancel clears old times',()=>{
  const g=game();apply(g);reserve(g)
  const old=g.state.booking
  g.request(g.slots().find(t=>g.format(t)==="12/23 21:30"));g.confirm();const target=g.state.booking
  assert.notEqual(old,target)
  assert.deepEqual(g.state.reminders.map(r=>g.format(r.at)),['12/22 18:00','12/23 18:30'])
  next(g);assert.match(messages(g),/面談のリマインド/)
  next(g);assert(g.state.ack);g.send('OK');assert(!g.state.ack)
  g.request(null);g.confirm();assert.equal(g.next(),undefined)
  const c=game();apply(c);reserve(c);c.request(null);c.confirm();c.advance(start+96*hour)
  assert.doesNotMatch(messages(c),/面談のリマインド|3時間前/)
})
test('practice: consent, previous day cutoff, 3h setting and block are honored',()=>{
  const none=game();apply(none,'25','通知なしで応募');reserve(none);assert(none.state.booking)
  assert.equal(none.state.reminders.length,0);assert.doesNotMatch(messages(none),/ご予約いただき/)
  const late=game({intake:{...settings,reminder3h:false},start:start+6*hour})
  apply(late);reserve(late,1);assert.equal(late.state.reminders.length,0)
  const blocked=game();apply(blocked);reserve(blocked);blocked.block();blocked.advance(start+96*hour)
  assert.doesNotMatch(messages(blocked),/面談のリマインド|3時間前/)
  assert.match(log(blocked),/ブロック中/)
})
test('practice: unblock settings same, custom and off; submitted answers stay attached',()=>{
  const a=game();apply(a);reserve(a);a.block();a.block();a.send('応募する');a.send('通知ありで応募')
  assert.match(messages(a),/回答済み/);assert.equal(a.state.stage,'ready');assert(a.state.booking)
  const b=game({intake:{...settings,unblock:{mode:'custom',greeting:'おかえり',station:'駅は？'}}})
  b.block();b.block();assert.match(messages(b),/おかえり/)
  b.send('応募する');b.send('通知ありで応募');b.send('練習');assert.match(messages(b),/駅は？/)
  const c=game({intake:{...settings,unblock:{mode:'off'}}})
  const first=messages(c);c.block();c.block();assert.equal(messages(c),first)
})
test('practice: first unbooked nudge fires once at 24h, never after a booking or cancel',()=>{
  const flow=reminderDraft('test','再案内です {{interview_link}}')
  const g=game({flow});apply(g);g.advance(start+23*hour);assert.doesNotMatch(messages(g),/再案内です/)
  next(g);g.advance(start+60*hour);assert.equal(messages(g).split('再案内です').length,2)
  assert.doesNotMatch(messages(g),/https?:/)
  const h=game({flow});apply(h);reserve(h);h.request(null);h.confirm();h.advance(start+24*hour)
  assert.doesNotMatch(messages(h),/再案内です/);assert.match(log(h),/予約歴/)
  const k=game({flow});apply(k,'31歳');k.advance(start+24*hour)
  assert.doesNotMatch(messages(k),/再案内です/)
})
test('practice: delayed branch reacts to reply, tag step and a booking in the meantime',()=>{
  const flow=starter('recruitment');flow.trigger='form'
  flow.nodes[0].body='初回　{{name}}';flow.nodes[0].next='tag'
  flow.nodes.push({id:'tag',name:'タグ',type:'tag',action:'add',tag:'custom',next:'wait'})
  const a=game({flow});apply(a)
  assert.match(messages(a),/初回　テストさん/);assert(a.state.tags.has('custom'))
  reserve(a);a.advance(start+24*hour);assert.doesNotMatch(messages(a),/面接希望日/)
  const b=game({flow});apply(b);b.advance(start+24*hour);assert.match(messages(b),/面接希望日/)
  flow.nodes.find(n=>n.id==='branch').condition='responded'
  const c=game({flow});apply(c);c.send('こんにちは');c.advance(start+24*hour)
  assert.doesNotMatch(messages(c),/面接希望日/);assert.match(log(c),/返信がある/)
})
test('practice: no outbound URLs and no cross-run mutation when a message is held',()=>{
  const flow=starter('recruitment')
  flow.nodes[0].body='固定 https://example.com/test?key=x と {{interview_link}}'
  const a=game({intake:null,flow,person:{budgetAvailable:false}})
  assert.equal(messages(a),'');assert.match(log(a),/配信枠なし/)
  const b=game({intake:null,flow});assert.doesNotMatch(messages(b),/https?:|key=/)
  b.block();b.block();b.advance(start+24*hour);assert.doesNotMatch(messages(b),/面接希望日/)
})

test('模擬LINEは追加質問の挿入順・年齢分岐・通知同意・確定後の任意質問を再現する',()=>{
  const questions=['greeting','name','station','age','thanks','confirm'].map((after,i)=>({after,text:'質問'+i}))
  const intake={...settings,questions}
  for(const [age,consent] of [['25',true],['31',true],['25',false]]){
    const g=game({intake})
    const reply=(msg,pattern)=>{g.send(msg);assert.match(messages(g).split('\n').at(-1),pattern)}
    g.send('応募する')
    reply(consent?'通知ありで応募':'通知なしで応募',/質問0/)
    reply('月',/名前/)
    reply('練習',/質問1/);reply('水',/最寄駅/);reply('駅',/質問2/)
    g.send('金');g.send(age)
    if(age==='31'){assert.equal(g.state.stage,'hold');assert.doesNotMatch(messages(g),/質問3/);continue}
    assert.match(messages(g),/質問3/)
    reply('土',/質問4/);assert.equal(g.canBook(),false)
    g.send('日');assert.equal(g.canBook(),true)
    reserve(g);assert.equal(g.offerFollowup(),consent)
    if(consent){
      reply('追加質問に回答',/質問5/);assert.equal(g.canBook(),true)
      const slot=g.state.booking
      g.send('希望なし');assert.equal(g.offerFollowup(),false);assert.equal(g.state.booking,slot)
      assert.equal(g.state.answers.extra_8,'希望なし')
    }
  }
})
