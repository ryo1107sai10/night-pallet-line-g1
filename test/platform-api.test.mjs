import test from 'node:test'
import assert from 'node:assert/strict'
import {platformApi} from '../public/platform-api.mjs'

test('北村さんの管理画面：入力のないPOSTもJSONとして送信する', async t => {
  const calls=[]
  t.mock.method(globalThis,'fetch',async (url, options)=>{
    const request=new Request(new URL(url,'https://example.test'),options)
    calls.push({method:request.method,path:new URL(request.url).pathname,
      contentType:request.headers.get('Content-Type'),body:await request.text()})
    return Response.json({url:'/platform/tenants/test/master/'})
  })
  for(const path of ['/tenants/test/enter','/logout']) await platformApi(path,'POST')
  assert.deepEqual(calls,[
    {method:'POST',path:'/api/v1/platform/tenants/test/enter',contentType:'application/json',body:'{}'},
    {method:'POST',path:'/api/v1/platform/logout',contentType:'application/json',body:'{}'},
  ])
})

test('北村さんの管理画面：入力のあるPOSTとGETの通信仕様を維持する', async t => {
  const calls=[]
  t.mock.method(globalThis,'fetch',async (url, options)=>{
    const r=new Request(new URL(url,'https://example.test'),options)
    calls.push({method:r.method,contentType:r.headers.get('Content-Type'),idempotency:r.headers.get('Idempotency-Key'),body:await r.text()})
    return Response.json({ok:true})
  })
  await platformApi('/session')
  const payload={legal_name:'検証代理店'}
  await platformApi('/agencies','POST',payload,'test-request-key-001')
  assert.deepEqual(calls,[
    {method:'GET',contentType:null,idempotency:null,body:''},
    {method:'POST',contentType:'application/json',idempotency:'test-request-key-001',body:JSON.stringify(payload)},
  ])
})

test('北村さんの管理画面：サーバーのエラーを引き続き表示できる',async t=>{
  t.mock.method(globalThis,'fetch',async()=>Response.json({message:'操作に必要な権限がありません。'},{status:403}))
  await assert.rejects(platformApi('/tenants/test/enter','POST'),/必要な権限がありません/)
})
