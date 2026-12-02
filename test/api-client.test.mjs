import test from 'node:test'
import assert from 'node:assert/strict'
import {jsonFetch,apiError,ApiError,diagnosticTarget} from '../public/api-client.mjs'
import {setupDraft,compareDraft,restoreDraft} from '../public/agency-conflict.mjs'

test('共通通信は入力なしの更新でもJSON形式・空本文を指定し、GETには本文を付けない',async t=>{
 const calls=[]
 t.mock.method(globalThis,'fetch',async(url,options)=>{
   const request=new Request(new URL(url,'https://example.test'),options)
   calls.push({method:request.method,type:request.headers.get('content-type'),body:await request.text(),idem:request.headers.get('Idempotency-Key')})
   return Response.json({ok:true})
 })
 for(const method of ['POST','PATCH','PUT','DELETE'])await jsonFetch('/api/test',{method,headers:{'Idempotency-Key':'stable-test-key'}})
 await jsonFetch('/api/test',{method:'GET'})
 for(const call of calls.slice(0,4))assert.deepEqual([call.type,call.body,call.idem],['application/json','{}','stable-test-key'])
 assert.deepEqual(calls.at(-1),{method:'GET',type:null,body:'',idem:null})
})
test('バイナリのアップロード形式と内容を維持する',async t=>{
 t.mock.method(globalThis,'fetch',async(url,options)=>{
   const req=new Request(new URL(url,'https://example.test'),options)
   assert.equal(req.headers.get('content-type'),'image/png')
   assert.deepEqual([...new Uint8Array(await req.arrayBuffer())],[1,2,3])
   return Response.json({ok:true})
 })
 await jsonFetch('/api/image',{method:'POST',headers:{'Content-Type':'image/png'},body:new Uint8Array([1,2,3])})
})
test('JSONではない通信エラーは意味が分かる文言、HTTP状態、照会番号で返す',async t=>{
 const correlation='11111111-1111-4111-8111-111111111111'
 t.mock.method(globalThis,'fetch',async()=>new Response('<html>upstream unavailable</html>',{status:503,headers:{'X-Request-ID':correlation}}))
 const response=await jsonFetch('/api/test',{method:'POST'})
 const error=apiError(response,await response.json())
 assert.equal(error.status,503);assert.equal(error.correlationId,correlation);assert.ok(error.unknownResult);assert.match(error.message,/お問い合わせ番号/)
 assert.doesNotMatch(error.message,/html|upstream/)
})
test('ネットワークが途絶えても書き込みを勝手に再送しない',async t=>{
 let count=0
 t.mock.method(globalThis,'fetch',async()=>{count++;throw Error('private debug message')})
 await assert.rejects(jsonFetch('/api/test',{method:'POST'}),error=>error instanceof ApiError&&error.unknownResult&&/履歴を確認/.test(error.message)&&!error.message.includes('private debug'))
 assert.equal(count,1)
})
test('処理が応答しない場合はタイムアウトし、作業結果が不明と表示する',async t=>{
 let calls=0
 t.mock.method(globalThis,'fetch',async (_url,options)=>{calls++;return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}))})
 await assert.rejects(jsonFetch('/api/test',{method:'POST',timeoutMs:10}),e=>e.code==='TIMEOUT'&&e.unknownResult)
 assert.equal(calls,1)
})
test('APIの競合状態・入力項目・ログインコードは保持する',()=>{
 const response=Response.json({},{status:409})
 const e=apiError(response,{code:'CONFLICT',message:'状態が変わりました。'})
 assert.equal(e.code,'CONFLICT');assert.equal(e.status,409)
 const field=apiError(Response.json({},{status:400}),{code:'INVALID_INPUT',field_errors:{email:'format'},message:'入力内容を確認してください。'})
 assert.match(field.message,/メールアドレス/);assert.deepEqual(field.fieldErrors,{email:'format'})
})
test('競合後は、別担当者が編集した未変更項目を戻さない',()=>{
 const state={id:'fixture',features:{forms_enabled:false,sources_enabled:false}}
 const draft=setupDraft('features',state,{forms_enabled:false,sources_enabled:true})
 const latest={id:'fixture',features:{forms_enabled:true,sources_enabled:false}}
 assert.deepEqual(compareDraft(draft,latest),[{key:'sources_enabled',current:false,intended:true}])
 const form={elements:{forms_enabled:{type:'checkbox',checked:true},sources_enabled:{type:'checkbox',checked:false}}}
 restoreDraft(form,draft)
 assert.equal(form.elements.forms_enabled.checked,true)
 assert.equal(form.elements.sources_enabled.checked,true)
})
test('監視分類は管理画面のみ。URL・個人予約・認可戻り先を送信対象にしない',()=>{
 assert.deepEqual(diagnosticTarget('/platform/'),{path:'/api/v1/platform/diagnostics/ui',screen:'platform'})
 assert.deepEqual(diagnosticTarget('/interview/staff.html'),{path:'/api/v1/diagnostics/ui',screen:'interview'})
 for(const path of ['/reserve/fixture','/book/fixture','/master/enrollment/','/interview/google-return.html','/account/fixture'])assert.equal(diagnosticTarget(path),null)
})

test('結果不明の後に利用者が同じ操作を選び直した場合だけ、以前の冪等キーを使う',async t=>{
 let count=0;const keys=[]
 t.mock.method(globalThis,'fetch',async(_url,options)=>{
   keys.push(options.headers.get('Idempotency-Key'));count++
   if(count===1)throw Error('lost response')
   return Response.json({ok:true})
 })
 const call=key=>jsonFetch('/api/test/idempotent',{method:'POST',headers:{'Idempotency-Key':key},body:'{"fixture":1}'})
 await assert.rejects(call('first-key'),e=>e.unknownResult)
 assert.equal(count,1)
 await call('second-key')
 await call('third-key')
 assert.deepEqual(keys,['first-key','first-key','third-key'])
})
