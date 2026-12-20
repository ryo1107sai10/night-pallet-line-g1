import assert from 'node:assert/strict'
import test from 'node:test'
import {budgetWarning} from '../public/line-budget.mjs'
import {lineAttestations,lineRecord,recordAndVerify} from '../public/line-setup.mjs'

test('通常の比率変更は確認不要。料金、配信停止、通数不明の場合は確認する',()=>{
 const state={monthly_limit:150,store_used:19,notification_reserve_percent:10,channels:[{available:true,line_limit:200,line_remaining:100,remaining:100}]}
 assert.equal(budgetWarning(state,150,12),'')
 for(const [cap,reserve] of [[160,10],[null,10],[150,0],[150,100],[19,10],[20,10]])assert.ok(budgetWarning(state,cap,reserve))
 for(const channel of [{available:false},{...state.channels[0],remaining:5}])assert.ok(budgetWarning({...state,channels:[channel]},150,12))
})
const form={ownership_verified:'on',redelivery_enabled:'on',auto_reply_checked:'on'}
test('LINE初回保存はトークンとWebhookを順に照合し、到着は自動認定しない',async()=>{
 const calls=[],checks={}
 const api=async(path,method,data)=>{
   calls.push([path,method,data.revision])
   if(path==='/console')Object.assign(checks,data)
   if(path==='/check-token')checks.token_verified=true
   if(path==='/check-webhook')checks.webhook_verified=true
   return {checks,revision:data.revision+1}
 }
 await recordAndVerify({revision:8,checks:{}},'',api,{...form,non_developer:'on'})
 assert.deepEqual(calls,[['/console','PATCH',8],['/check-token','POST',9],['/check-webhook','POST',10]])
 assert.equal(checks.delivery_confirmed,false)
 assert.equal(checks.non_developer,false)
 checks.send_accepted=true
 await recordAndVerify({revision:11,checks},'',api,{...form,non_developer:'on'})
 assert.equal(calls.length,4)
 assert.ok(checks.non_developer&&checks.delivery_confirmed)
})
test('LINE確認の一部だけ記録済みの場合は、未確認項目を勝手に有効化しない',async()=>{
 const current={checks:{ownership_verified:true,non_developer:true},revision:1}
 const manual=lineAttestations(current.checks)
 assert.equal(manual.length,6)
 const recorded=lineRecord(current,Object.fromEntries(manual.filter(i=>i.checked).map(i=>[i.name,'on'])))
 assert.ok(recorded.ownership_verified&&!recorded.provider_verified)
 assert.ok(recorded.non_developer&&!recorded.delivery_confirmed)
 const calls=[]
 const message=await recordAndVerify({checks:{},revision:1},'',async p=>{calls.push(p);return {checks:{},revision:2}},form)
 assert.deepEqual(calls,['/console','/check-token'])
 assert.match(message,/見直し/)
})
