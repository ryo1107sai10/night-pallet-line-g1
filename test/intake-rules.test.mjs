import test from 'node:test'
import assert from 'node:assert/strict'
import {intakeTemplate,intakePlan} from '../public/studio/interview-intake-template.mjs'
import {decision,ruleIssues,rehearsal,seek,examplePath} from '../public/studio/intake-rules.mjs'
import {template} from '../public/studio/intake-editor.mjs'
import {createPractice} from '../public/studio/practice.mjs'
const q={...template(0),id:'q_start',after:'name'}
const settings={...intakeTemplate,questions:[q],faqs:[{keys:['送り','送迎'],reply:'送迎はご相談ください。'}]}
test('11種のテンプレートの全選択肢と登録済みFAQの判定例',()=>{
  for(let i=0;i<11;i++){
    const s={...settings,questions:[{...q,...template(i)}]}
    assert.deepEqual(ruleIssues(s),[])
    assert.deepEqual(rehearsal(s).filter(t=>!t.ok),[])
    for(const t of rehearsal(s).filter(t=>t.q))assert.ok(examplePath(intakePlan(s),t,s.faqs).ok,t.label)
  }
})
test('肯定・否定・質問・矛盾を混同しない',()=>{
  for(const v of ['経験あります','ガルバやってました','ガルバで働いてました','経験はあります','経験あり！'])assert.equal(decision(q,v).index,0)
  for(const v of ['経験ありません','経験はないです','初めてです！','未経験です🥺','やったことないです'])assert.equal(decision(q,v).index,1)
  for(const v of ['経験はあるけどほぼ未経験です','経験者ではないけど','未経験ですが経験あり'])assert.equal(decision(q,v).kind,'retry')
  assert.equal(decision(q,'送りってありますか？',{},[],settings.faqs).kind,'faq')
  assert.equal(decision(q,'担当者').kind,'handoff')
  assert.equal(decision({...q,mode:'choice'},'経験あります').kind,'retry')
})
test('AND・OR・数値・タグ・前の回答・除外・複数一致・優先順',()=>{
  const r={...q.routes[0],conditions:[{field:'self',op:'gte',values:['3']},{field:'q_old',op:'prefix',values:['深夜']},{field:'tag',op:'exact',values:['tag1']}],exclude:['なし']}
  const a={...q,mode:'free',routes:[r]}
  assert.equal(decision(a,'週３日',{q_old:'深夜帯'},['tag1']).index,0)
  assert.equal(decision(a,'2日',{q_old:'深夜帯'},['tag1']).kind,'retry')
  r.join='any'
  assert.equal(decision(a,'別の回答',{},['tag1']).index,0)
  assert.equal(decision(a,'なし',{},['tag1']).kind,'retry')
  a.routes.push({...r,conditions:[{field:'self',op:'suffix',values:['日']}]})
  assert.equal(decision(a,'3日').kind,'retry')
  a.priority=true
  assert.equal(decision(a,'3日').index,0)
})
test('同じ区間での前進と合流のみ許可し、必須の年齢確認は飛ばせない',()=>{
  const a={...structuredClone(q),key:'extra_1'},b={after:'name',key:'extra_2',text:'もう一問',id:'q_b'},age={key:'age',after:'age',text:'年齢'}
  const route=a.routes[1],state={answers:{extra_1:'未経験'}}
  for(const next of ['age',a.id,'q_missing']){
    route.next=next
    assert(ruleIssues({questions:[a,b]}).length>0)
  }
  route.next=b.id
  assert.equal(seek([a,b,age],state,a,route).item,b)
  route.next='common'
  assert.equal(seek([a,b,age],state,a,route).item,age)
  assert.deepEqual(state.answers,{extra_1:'未経験'})
})
test('模擬応募の途中の質問・追加回答・引き継ぎと再開・終了',()=>{
  const start=()=>{const g=createPractice({intake:settings,store:'練習'});for(const t of ['応募する','通知ありで応募','仮名'])g.send(t);return g}
  const g=start()
  g.send('送りはありますか？');assert.equal(g.state.stage,'question')
  g.send('経験あり');assert.equal(g.state.detail.index,0)
  g.send('架空業種');assert.equal(g.state.stage,'station')
  g.send('架空駅');g.send('25歳');assert(g.canBook())
  const h=start();h.send('不明');h.send('不明');assert.equal(h.state.stage,'branch_review')
  h.retry();h.send('未経験');assert.equal(h.state.stage,'station')
  const k=start();k.send('相談したい');assert.equal(k.state.stage,'branch_review')
})
