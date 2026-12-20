import test from 'node:test'
import assert from 'node:assert/strict'
import {LineAPI} from '../dist/line.js'
import {lineAttestations,lineRecord} from '../public/line-setup.mjs'
import {testerStage,lineGuide,explainLineCheck} from '../public/line-diagnostics.mjs'

test('4項目目は表示し、LINE受付前は入力しても保存しない',()=>{
  for(const checks of [{},{tester_verified:true,receive_verified:true},{send_accepted:false}]){
    const rows=lineAttestations(checks)
    assert.deepEqual(rows.map(r=>r.disabled),[false,false,false,true])
    const message=lineRecord({checks},{non_developer:'on',delivery_confirmed:'on'})
    assert.equal(message.delivery_confirmed,false)
    assert.equal(message.non_developer,false)
  }
  const checks={send_accepted:true}
  assert.equal(lineAttestations(checks)[3].disabled,false)
  assert.equal(lineRecord({checks},{}).delivery_confirmed,false)
  assert.equal(lineRecord({checks},{non_developer:'on'}).delivery_confirmed,true)
})
test('接続テストの進捗は受付と送信待ち・期限切れ・不明を区別する',()=>{
  const t={expires_at:new Date(Date.now()+100000).toISOString()}
  assert.equal(testerStage(t),'verify')
  t.verified_at=new Date().toISOString()
  assert.equal(testerStage(t),'receive')
  t.received=true
  assert.equal(testerStage(t),'ready')
  t.expires_at=new Date(0).toISOString()
  assert.equal(testerStage(t),'expired')
  for(const status of ['queued','submitting','unknown','accepted','cancelled','failed']){
    const key=testerStage({...t,send_status:status})
    assert.equal(key,['queued','submitting'].includes(status)?'sending':status)
    assert.notDeepEqual(lineGuide(key),lineGuide('unavailable'))
  }
})
const credentials={access_token:'hidden-token',token_type:'console'}
const dest='https://example.test/expected'
for(const [method,responses,key] of [
  ['token',[401],'token_rejected'],
  ['token',[{client_id:'00000'}],'wrong_channel'],
  ['token',[{client_id:'12345'},403],'bot_unavailable'],
  ['webhook',[403],'token_rejected'],
  ['webhook',[400],'webhook_read'],
  ['webhook',[{endpoint:'https://example.test/private'}],'webhook_url'],
  ['webhook',[{endpoint:dest,active:false}],'webhook_off'],
  ['webhook',[{endpoint:dest,active:true},{success:false}],'webhook_test'],
  ['webhook',[429],'busy'],['token',[503],'unavailable']
])test('LINE照合 '+method+' '+key+' は機密情報を含めず原因を案内',async()=>{
  const reports=[]
  const api=new LineAPI(async()=>{
    const entry=responses.shift()
    return typeof entry==='number'?Response.json({error:'hidden-token'},{status:entry}):Response.json(entry)
  })
  const report=issue=>reports.push(issue)
  const attempt=method==='token'?api.botIdentityForChannel('12345',credentials,report):api.checkWebhook(credentials,dest,report)
  if(key==='busy'||key==='unavailable')await assert.rejects(attempt)
  else assert.ok(!await attempt)
  assert.deepEqual(reports,[key])
  assert.doesNotMatch(lineGuide(key).join(' '),/hidden-token|example.test/)
  assert.equal(responses.length,0)
})

const saved=Object.freeze({ownership_verified:true,provider_verified:true,redelivery_enabled:true,auto_reply_checked:true})
const ready=Object.freeze({...saved,token_verified:true,webhook_verified:true})
test('項目別の案内は未保存の記録と照合待ちを区別し、先に解決する項目へ誘導する',()=>{
  const pending=explainLineCheck('receive_verified',{...saved,redelivery_enabled:false})
  assert.equal(pending.target,'form')
  assert.match(pending.reason,/Webhookの再送/)
  assert.doesNotMatch(pending.reason,/管理権限|自動応答/)
  assert.equal(explainLineCheck('webhook_verified',saved,{webhook:'token_first'}).target,'token')
  assert.equal(explainLineCheck('tester_verified',saved).target,'token')
  assert.equal(explainLineCheck('tester_verified',{...saved,token_verified:true}).target,'webhook')
  for(const key of ['webhook_verified','tester_verified','receive_verified','delivery_confirmed']){
    const h=explainLineCheck(key,ready,{webhook:'webhook_url'})
    assert.equal(h.target,'webhook')
    assert.match(h.reason,/URLが一致しません/)
    assert.match(h.steps.join(' '),/専用URLをコピー.*Webhookだけ再診断/)
  }
  assert.equal(explainLineCheck('receive_verified',ready,{token:'unavailable',webhook:'webhook_url'}).target,'token')
  assert.equal(explainLineCheck('not_a_key',ready),null)
})
test('テストの進行に合わせ、期限切れ、1通目、2通目、受付待ち、端末確認を案内する',()=>{
  const test={expires_at:new Date(Date.now()+60000).toISOString(),code:'SHOULD_NOT_APPEAR'}
  const expired=explainLineCheck('tester_verified',ready,{}, {...test,expires_at:new Date(0).toISOString()})
  assert.match(expired.reason,/有効期限/)
  assert.match(expired.steps[0],/テストコードを発行/)
  const first=explainLineCheck('tester_verified',ready,{},test,true)
  assert.match(first.reason,/1通目/)
  assert.doesNotMatch(JSON.stringify(first),/SHOULD_NOT_APPEAR|動作確認/)
  const verified={...test,verified_at:'verified'}
  const second=explainLineCheck('receive_verified',ready,{},verified)
  assert.match(second.reason,/2通目/)
  assert.match(second.steps.join(' '),/動作確認.*Webhook/)
  assert.equal(second.target,'tests')
  const waiting=explainLineCheck('send_accepted',ready,{send:'failed'},{...verified,received:true,send_status:'queued'})
  assert.equal(waiting.problem,null)
  assert.match(waiting.steps[0],/もう一度送らず/)
  const receipt=explainLineCheck('delivery_confirmed',{...ready,send_accepted:true})
  assert.equal(receipt.target,'receipt')
  assert.match(receipt.steps.join(' '),/届いていない場合はチェックせず/)
})
test('送信結果不明や失敗では推測を断定せず、再送より先に履歴を案内する',()=>{
  for(const key of ['send_accepted','delivery_confirmed']){
    const unknown=explainLineCheck(key,ready,{send:'unknown'})
    assert.equal(unknown.target,'history')
    assert.match(unknown.steps.join(' '),/再送せず/)
    assert.doesNotMatch(unknown.steps.join(' '),/1通送る|コードを発行/)
    const active={expires_at:new Date(Date.now()+60000).toISOString(),received:true,verified_at:'verified'}
    assert.equal(explainLineCheck(key,ready,{send:'unknown'},active).target,'history')
    const failed=explainLineCheck(key,ready,{send:'failed'})
    assert.equal(failed.target,'history')
    assert.match(failed.steps.join(' '),/原因はまだ確定できません/)
  }
})
