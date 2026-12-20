import {test} from 'node:test'
import assert from 'node:assert/strict'
import {branchSummary,comparePublished,fixedLinks,messageTiming,remapLinks,reminderDraft,safeReminder} from '../public/studio/guidance.mjs'
import {simulationCases,copyFlow,wizardFlow} from '../public/studio/studio-tools.mjs'
import {validate} from '../public/studio/engine.mjs'

const reminder=()=>reminderDraft('line-a','面談日時を選択してください。\n{{interview_link}}')
test('再案内は待機後に1回だけ。予約済みの経路やURLなし、複数回、再参加は禁止',()=>{
  assert.deepEqual(validate(reminder(),true),[])
  for(const edit of [g=>g.nodes[0].minutes=59,g=>g.nodes[0].minutes=10081,g=>g.nodes[1].yes='notice',g=>g.nodes[1].condition='consent',
    g=>g.nodes[2].body='リンクなし',g=>g.nodes[2].next='notice',g=>g.nodes[2].category='marketing',
    g=>g.rejoin=true,g=>g.nodes.push({id:'extra',type:'end',name:'不要'})]){
    const g=reminder()
    edit(g)
    assert.equal(safeReminder(g),false)
    assert.ok(validate(g,true).some(e=>e.message.includes('未予約の再案内')))
  }
})
test('9つの対象例と分岐説明が一致する',()=>{
  const g=reminder()
  const cases=simulationCases(g,{zone:'Asia/Tokyo',start:'2026-12-10T19:00',cutoff:'06:00',values:{interview_link:'https://example.test/link'},tags:[]})
  assert.equal(cases.length,9)
  for(const {label,result} of cases){
    assert.deepEqual(result.errors,[])
    assert.equal(result.count,label==='未予約・同意あり'?1:0,label)
  }
  assert.equal(branchSummary(g,g.nodes[1],'yes'),'予約済み → 送らず終了')
  assert.equal(branchSummary(g,g.nodes[1],'no'),'未予約 → 「未予約の人への案内」を送信')
  assert.match(branchSummary(g,{...g.nodes[1],condition:'age_max',maxAge:30},'no'),/30歳超・未回答/)
  assert.deepEqual(messageTiming(g),['開始から24時間後'])
})
test('同じ店舗LINEでのみ再案内・応募後の待機・未予約タグの重複を検出する',()=>{
  const g=reminder()
  const other=wizardFlow({trigger:'form',channel:'line-a',name:'応募受付',first:'受付',follow:'再案内'})
  assert.deepEqual(messageTiming(other),['開始時','開始から24時間後'])
  assert.equal(comparePublished(g,other),true)
  assert.equal(comparePublished(g,{...other,channel:'line-b'}),false)
  assert.equal(comparePublished(g,{...other,trigger:'interview_booked'}),false)
  assert.equal(comparePublished(g,{...other,trigger:'tag_added',triggerTag:'interview_pending'}),true)
  assert.equal(comparePublished(g,{...other,trigger:'tag_added',triggerTag:'other'}),false)
})
test('他店舗の固定リンクとボタンを差し替え・削除しても元の文面やタグは不変',()=>{
  const a='https://example.test/map',b=a+'-b'
  const source=reminder()
  const m=source.nodes[2]
  m.body+='\n地図 '+a+'。\n'+b
  m.rich={kind:'buttons',buttons:[{label:'地図',url:a},{label:'詳細',url:b}]}
  const snapshot=structuredClone(source)
  assert.deepEqual(fixedLinks(source),[a,b])
  const output=remapLinks(copyFlow(source,{name:'コピー',channel:'line-b'}),new Map([[a,b],[b,'']]))
  assert.deepEqual(fixedLinks(output),[b])
  assert.deepEqual(output.nodes[2].rich.buttons,[{label:'地図',url:b}])
  assert.ok(output.nodes[2].body.includes('{{interview_link}}'))
  assert.deepEqual(source,snapshot)
})
