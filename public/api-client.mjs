// Shared same-origin API transport. No automatic retry of writes: a lost
// response does not prove that the server did not apply an operation.
const writes=new Set(['POST','PUT','PATCH','DELETE'])
const requestId=value=>typeof value==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)?value:null
const generic='操作を完了できませんでした。'
const unknown='通信結果を確認できませんでした。処理が完了している可能性があります。画面や履歴を確認してから再操作してください。'

// Only keep a short-lived hash and the existing idempotency key after an
// ambiguous outcome. No input/credentials are saved to browser storage.
const uncertainAttempts=new Map()
async function attemptFingerprint(url,method,body,headers){
  if(!headers.has('Idempotency-Key')||typeof body!=='string'||!globalThis.crypto?.subtle)return null
  try{
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(method+'\n'+String(url)+'\n'+body))
    return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('')
  }catch{return null}
}
function saveUncertain(key,id){
  if(!key||!id)return
  const time=Date.now()
  for(const [fingerprint,entry] of uncertainAttempts)if(entry.expires<=time)uncertainAttempts.delete(fingerprint)
  if(uncertainAttempts.size>=50)uncertainAttempts.delete(uncertainAttempts.keys().next().value)
  uncertainAttempts.set(key,{id,expires:time+10*60*1000})
}

export class ApiError extends Error {
  constructor(message,{status=0,code='NETWORK_ERROR',correlationId=null,fieldErrors={},retryable=false,unknownResult=false}={}){
    super(message);this.name='ApiError';this.status=status;this.code=code
    this.correlationId=correlationId;this.fieldErrors=fieldErrors
    this.retryable=retryable;this.unknownResult=unknownResult
  }
}

export function apiError(response,data,fallback=generic){
  const status=response?.status??0
  const fields=data?.field_errors&&typeof data.field_errors==='object'?data.field_errors:{}
  const correlationId=requestId(data?.correlation_id)??requestId(response?.headers?.get?.('X-Request-ID'))
  const code=typeof data?.code==='string'?data.code:'HTTP_ERROR'
  let message=typeof data?.message==='string'&&data.message?data.message:fallback
  if(code==='UNAUTHENTICATED')message='ログインの有効期限が切れた可能性があります。管理画面からログインし直してください。'
  const labels={tenant:'法人ID',email:'メールアドレス',password:'パスワード',code:'6桁の認証コード',name:'名前',legal_name:'代理店名',slug:'法人ID',store_name:'店舗名',reason:'確認者・変更理由',monthly_limit:'月間送信上限',reference:'確認記録',calendar_id:'Googleカレンダー',starts_at:'開始日時',ends_at:'終了日時',address:'所在地',responsible:'責任者',business_type:'営業区分'}
  const known=[...new Set(Object.keys(fields).map(key=>labels[key.split('.').at(-1)]).filter(Boolean))]
  if(status===400&&known.length)message+=' 確認する項目：'+known.join('、')+'。'
  const help=correlationId&&(status>=500||status===415)?'（お問い合わせ番号：'+correlationId+'）':''
  return new ApiError(message+help,{status,code,correlationId,fieldErrors:fields,retryable:data?.retryable===true,unknownResult:status>=500})
}

// Preserve binary uploads and special headers. GET/HEAD never receive a body.
// The returned object contains the parsed payload and a familiar response
// interface so callers can still handle expected states (401, 409, 410, etc).
export async function jsonFetch(url,options={}){
  const {timeoutMs=55000,signal:callerSignal,...init}=options
  const method=String(init.method??'GET').toUpperCase()
  const headers=new Headers(init.headers)
  let body=init.body
  if(writes.has(method)){
    if(!headers.has('Content-Type'))headers.set('Content-Type','application/json')
    if(body===undefined&&headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()==='application/json')body='{}'
  }else if(['GET','HEAD'].includes(method))body=undefined
  const fingerprint=await attemptFingerprint(url,method,body,headers)
  const existing=fingerprint?uncertainAttempts.get(fingerprint):null
  if(existing&&existing.expires>Date.now())headers.set('Idempotency-Key',existing.id)
  else if(fingerprint)uncertainAttempts.delete(fingerprint)
  const remember=()=>saveUncertain(fingerprint,headers.get('Idempotency-Key'))
  const controller=new AbortController()
  let timedOut=false
  const cancel=()=>controller.abort(callerSignal?.reason)
  if(callerSignal?.aborted)cancel()
  else callerSignal?.addEventListener('abort',cancel,{once:true})
  const timer=setTimeout(()=>{timedOut=true;controller.abort()},timeoutMs)
  try{
    const response=await fetch(url,{...init,method,headers,body,signal:controller.signal})
    let data
    try{data=await response.json()}
    catch(error){
      if(controller.signal.aborted)throw error
      if(response.status===204&&response.ok)data={}
      else if(response.ok)throw new ApiError(writes.has(method)?unknown:'画面の通信結果を読み込めませんでした。再読み込みしてください。',{
        status:response.status,code:'INVALID_RESPONSE',correlationId:requestId(response.headers.get('X-Request-ID')),unknownResult:writes.has(method)
      })
      else data={message:response.status===401?'ログインの有効期限が切れました。ログインし直してください。':response.status>=500?unknown:generic,code:'INVALID_RESPONSE'}
    }
    if(response.status>=500)remember()
    else if(fingerprint)uncertainAttempts.delete(fingerprint)
    return {ok:response.ok,status:response.status,headers:response.headers,data,json:async()=>data}
  }catch(error){
    if(error instanceof ApiError){if(error.unknownResult)remember();throw error}
    if(writes.has(method))remember()
    const message=writes.has(method)?unknown:timedOut?'読み込みに時間がかかっています。通信状況を確認して再読み込みしてください。':'通信できませんでした。接続を確認して再読み込みしてください。'
    throw new ApiError(message,{code:timedOut?'TIMEOUT':callerSignal?.aborted?'CANCELLED':'NETWORK_ERROR',unknownResult:writes.has(method),retryable:!writes.has(method)})
  }finally{clearTimeout(timer);callerSignal?.removeEventListener('abort',cancel)}
}

// Report only categorized browser failures from management screens. No URLs,
// store IDs, exception text, form values, or stack traces are submitted.
const scopePattern=/^(\/platform\/tenants\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(\/.*)$/i
export function diagnosticTarget(pathname){
  const match=scopePattern.exec(pathname)
  const sub=match?match[2]:pathname
  if(/^\/platform\/(?:tours\/)?$/.test(sub)&&!match)return {path:'/api/v1/platform/diagnostics/ui',screen:sub.includes('tours')?'tour':'platform'}
  const screens=[[/^\/master\/$/,'master'],[/^\/staff\/$/,'staff'],[/^\/studio\//,'studio'],[/^\/interview\/staff\.html$/,'interview'],[/^\/agency-line\/$/,'line'],[/^\/workflows\//,'workflows'],[/^\/operations\//,'operations']]
  for(const [pattern,screen] of screens)if(pattern.test(sub))return {path:(match?.[1]??'')+'/api/v1/diagnostics/ui',screen}
  return null
}
if(typeof window!=='undefined'&&typeof document!=='undefined'){
  const target=diagnosticTarget(location.pathname)
  const sent=new Set()
  function signalFailure(kind){
    if(!target||sent.has(kind)||sent.size>=2)return
    // Login and invite pages are not authenticated workspaces.
    if(!document.querySelector('#workspace:not([hidden]),#agency-stores,#tenants,#line-workspace,#operations-dashboard,#availability,#scenario-list,#studio,#tour-list,main'))return
    if(document.querySelector('#login:not([hidden])')?.getClientRects().length)return
    sent.add(kind)
    // Best-effort telemetry; never affect the current operation, never retry.
    void fetch(target.path,{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',keepalive:true,body:JSON.stringify({screen:target.screen,kind})}).catch(()=>{})
  }
  window.addEventListener('error',event=>{if(event.error||event.target instanceof HTMLScriptElement)signalFailure('javascript')},true)
  window.addEventListener('unhandledrejection',event=>{
    if(!(event.reason instanceof ApiError))signalFailure('unhandled_promise')
  })
}
