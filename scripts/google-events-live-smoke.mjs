// Dedicated real-Google-account acceptance check. The encrypted credential is
// held only in memory; no production DB, LINE user, or existing event is used.
import {createServer} from 'node:http'
import {randomBytes,randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
import {googleEventsFromEnvironment} from '../dist/google-events-oauth.js'

const expected=process.env.GOOGLE_EVENTS_TEST_ACCOUNT?.trim().toLowerCase()
const origin=new URL(process.env.PUBLIC_ORIGIN??'http://127.0.0.1:38443')
if(!expected||!/^[^@\s]+@[^@\s]+$/.test(expected)||origin.protocol!=='http:'||origin.hostname!=='127.0.0.1'||!origin.port||origin.pathname!=='/')
  throw new Error('Set GOOGLE_EVENTS_TEST_ACCOUNT and a loopback PUBLIC_ORIGIN (e.g. http://127.0.0.1:38443).')
if(process.env.GOOGLE_EVENTS_TEST_CONFIRM!=='dedicated-account-and-client')
  throw new Error('Use a dedicated Google test account and OAuth client. Set GOOGLE_EVENTS_TEST_CONFIRM=dedicated-account-and-client to confirm.')
const cfg={origin:origin.origin,master:randomBytes(32),external:false}
const sdk=googleEventsFromEnvironment(cfg,process.env.GOOGLE_CALENDAR_CLIENT_ID,process.env.GOOGLE_CALENDAR_CLIENT_SECRET)
if(!sdk)throw new Error('Configure an OAuth client, redirect URI, and token key before testing.')
const nonce=randomBytes(32).toString('base64url'),verifier=randomBytes(32).toString('base64url')
const authorize=sdk.authorization(nonce,verifier)
let received=false
let deliver
const codePromise=new Promise(resolve=>{deliver=resolve})
const server=createServer((req,res)=>{
  const u=new URL(req.url??'/',origin)
  if(u.pathname!=='/interview/google-return.html'||u.searchParams.get('state')!==nonce||received){
    res.writeHead(400,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});res.end('認証を確認できません。');return
  }
  received=true
  res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer'})
  res.end('Night PRO LINE Google OAuth 動作確認を実行します。このタブは閉じて構いません。')
  deliver(u.searchParams.get('code'))
})
let credential,eventStarted=false
const eventId='npltest'+randomUUID().replaceAll('-','')
try{
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(Number(origin.port),'127.0.0.1',resolve)})
  console.log('専用テストGoogleアカウントで次の認可URLを開き、Googleの同意を完了してください。')
  console.log(authorize)
  const code=await Promise.race([codePromise,new Promise(resolve=>setTimeout(()=>resolve(null),5*60*1000).unref())])
  if(!code)throw new Error('Google認可が完了しませんでした。')
  const result=await sdk.exchange(code,verifier,expected)
  credential=sdk.protectedCredential({tenant_id:randomUUID(),store_id:randomUUID(),linked_by:randomUUID(),calendar_id:result.calendar},result.refresh)
  console.log('OK: 本人確認・認可コード交換・暗号化・保存トークンでの接続')
  // Only insert our uniquely identified synthetic appointment, never modify
  // an existing Google event. Inspect a free one-hour window first.
  const now=Date.now(),base=Math.ceil((now+86400000)/1800000)*1800000
  let first
  const busy=await sdk.busy(credential,new Date(base),new Date(base+7*86400000))
  for(let t=base;t<base+7*86400000;t+=3600000){
    if(!busy.some(b=>+b.starts_at<t+3600000&&+b.ends_at>t)){first=t;break}
  }
  if(first===undefined)throw new Error('専用アカウントの空き枠がありません。')
  const from=new Date(first),to=new Date(first+3600000)
  eventStarted=true
  await sdk.upsert(credential,eventId,{starts_at:from,ends_at:new Date(first+1800000)},'Night PRO LINE OAuth 動作確認（来店不要）')
  assert.ok((await sdk.listEvents(credential,from,to)).some(e=>e.id===eventId))
  console.log('OK: 予定作成・一覧取得')
  const moved=new Date(first+1800000)
  await sdk.upsert(credential,eventId,{starts_at:moved,ends_at:to},'Night PRO LINE OAuth 日時変更確認（来店不要）')
  const saved=(await sdk.listEvents(credential,from,to)).filter(e=>e.id===eventId)
  assert.equal(saved.length,1);assert.equal(Date.parse(saved[0].start?.dateTime??''),+moved)
  console.log('OK: 同じ予定の日時変更')
  await sdk.upsert(credential,eventId,null)
  assert.ok(!(await sdk.listEvents(credential,from,to)).some(e=>e.id===eventId))
  eventStarted=false
  console.log('OK: 削除・一覧で消去確認')
}catch(error){
  // Do not print Google request URLs, headers, codes, or response payloads.
  console.error('検証が完了しませんでした。',error?.code??error?.name??'ERROR')
  process.exitCode=1
}finally{
  if(credential&&eventStarted){
    try{await sdk.upsert(credential,eventId,null)}catch{console.error('動作確認用イベントを手動で削除してください。ID:',eventId);process.exitCode=1}
  }
  if(credential){
    try{await sdk.revoke(credential);console.log('OK: 専用テスト認可の取り消し')}catch{console.error('Googleアカウントからテストアプリの許可を取り消してください。');process.exitCode=1}
  }
  if(server.listening)await new Promise(resolve=>server.close(resolve))
}
