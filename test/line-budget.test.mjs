import test from 'node:test'
import assert from 'node:assert/strict'
import {LineAPI} from '../dist/line.js'
import {budgetSummary,budgetBlock} from '../dist/delivery-budget.js'

const store={monthly_limit:null,notification_reserve_percent:10}
const usage={monthly:0,channel_count:0,in_flight:0}
const quota=used=>({limit:200,used})
const block=(used,kind,settings=store,counts=usage)=>budgetBlock(settings,counts,{quota:quota(used),channel:'a',kind})
test('LINE月間上限と使用数を読み取り、80％・90％・100％の境界を判定',async()=>{
  const calls=[]
  const line=new LineAPI(async url=>{
    const path=new URL(url).pathname
    calls.push(path)
    return Response.json(path.endsWith('/consumption')?{totalUsage:160}:{type:'limited',value:200})
  })
  assert.deepEqual(await line.quota({access_token:'mock-only'}),quota(160))
  assert.deepEqual(calls,['/v2/bot/message/quota','/v2/bot/message/quota/consumption'])
  for(const [used,level] of [[0,0],[159,0],[160,80],[179,80],[180,90],[199,90],[200,100],[202,100]]){
    const view=budgetSummary(store,usage,quota(used))
    assert.equal(view.warning,level)
    assert.equal(view.remaining,Math.max(0,200-used))
    assert.equal(view.ordinary,Math.max(0,180-used))
  }
  assert.equal(budgetSummary(store,usage,{limit:5000,used:160}).ordinary,4340)
})
test('面接確定・本人確認・前日・3時間前は確保分を使える。通常配信は使えない',()=>{
  for(const kind of [undefined,'interview_link','intake_prompt','interview_waitlist','chat_reply','marketing']){
    assert.equal(block(179,kind),null)
    assert.match(block(180,kind),/面接通知用/)
  }
  for(const kind of ['interview_confirm','interview_reminder','interview_reminder_3h','interview_request','interview_request_result']){
    assert.equal(block(199,kind),null)
    assert.match(block(200,kind),/LINEの月間通数/)
    assert.match(block(0,kind,{...store,monthly_limit:20},{...usage,monthly:20}),/店舗の月次/)
  }
})
test('既存店の100通と確保ゼロを維持し、手動上限・LINE上限を別々に守る',()=>{
  const legacy={monthly_limit:100,notification_reserve_percent:0}
  assert.equal(block(199,undefined,legacy,{...usage,monthly:99}),null)
  assert.match(block(130,undefined,legacy,{...usage,monthly:100}),/店舗の月次/)
  assert.match(block(200,undefined,legacy),/LINEの月間/)
  const manual={...store,monthly_limit:50}
  const summary=budgetSummary(manual,{...usage,monthly:40},quota(0))
  assert.equal(summary.warning,80)
  assert.equal(summary.reserve,5)
  assert.equal(summary.ordinary,5)
  assert.match(block(0,undefined,manual,{...usage,monthly:45}),/面接通知用/)
  assert.equal(budgetSummary(manual,usage,quota(198)).remaining,2)
})
test('未設定・取得失敗・同時送信・反映遅延でも枠を過大表示しない',()=>{
  assert.equal(budgetSummary(store,usage,null).remaining,null)
  assert.match(budgetBlock(store,usage,{quota:null}),/確認できません/)
  const none={limit:null,used:8}
  assert.equal(budgetSummary(store,usage,none).remaining,null)
  assert.match(budgetBlock(store,usage,{quota:none}),/手動上限/)
  assert.equal(budgetSummary({...store,monthly_limit:40},usage,none).remaining,40)
  assert.equal(budgetSummary(store,usage,{limit:0,used:0}).warning,100)
  assert.match(block(179,undefined,store,{...usage,in_flight:1}),/面接通知用/)
  assert.match(block(0,undefined,store,{...usage,channel_count:180}),/面接通知用/)
})
