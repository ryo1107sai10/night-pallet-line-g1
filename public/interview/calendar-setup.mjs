import {jsonFetch,apiError} from '/static/api-client.mjs'
import {workspace,workspacePath,scopeWorkspaceLinks,rememberReturnWorkspace} from '/static/workspace-path.mjs'
import {drawCalendarRequestManager} from './calendar-connect-manager.mjs'
scopeWorkspaceLinks()
const select=document.querySelector('#calendar-setup-store'),status=document.querySelector('#calendar-setup-state'),root=document.querySelector('#calendar-setup-root')
const detail=document.querySelector('#calendar-setup-interview'),back=document.querySelector('#calendar-admin-back')
let generation=0
async function call(path,method='GET',body){
 const res=await jsonFetch(workspacePath('/api/v1'+path),{method,...(body?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})})
 const data=await res.json()
 if(!res.ok)throw apiError(res,data,'操作できませんでした。')
 return data
}
async function draw(){
 const current=++generation,store=select.value
 root.replaceChildren()
 if(!store){status.textContent='管理対象の店舗がありません。';return}
 const q='?store='+encodeURIComponent(store);history.replaceState(null,'',location.pathname+q)
 detail.href=workspacePath('/interview/staff.html'+q+'#availability')
 back.href=workspacePath('/master/'+q)
 status.textContent='接続状況を確認中…'
 const path='/stores/'+encodeURIComponent(store)+'/interviews/availability'
 try{
  const data=await call(path)
  if(current!==generation)return
  const renderState=d=>{
   status.textContent=d.google_enabled===false?'Googleカレンダーの空き時間照合がOFFです。':d.google.connected?'空き時間照合：連携済み ／ 予定登録：'+(d.google_write_granted&&d.google_write_enabled?'有効':'未設定'):'空き時間照合：未連携'
  }
  renderState(data)
  if(data.google_enabled===false){const p=document.createElement('p');p.textContent='店舗の採用機能設定からGoogleカレンダー空き時間照合を有効にしてください。';root.append(p);return}
  if(!data.calendar_picker_available&&!data.events_oauth_available){status.textContent='この店舗では連携依頼を発行できません。管理権限とGoogle連携設定を確認してください。';return}
  if(data.events_oauth_available){
    const direct=document.createElement('button');direct.type='button';direct.className='primary'
    direct.textContent=data.events_oauth?'Googleカレンダーと再連携':'Googleカレンダーと連携'
    direct.onclick=async()=>{direct.disabled=true;try{const result=await call(path+'/google/events','POST',{});if(current===generation){rememberReturnWorkspace('google',store);location.assign(result.url)}}catch(error){if(current===generation)status.textContent=error.message;direct.disabled=false}}
    root.append(direct)
  }
  root.append(drawCalendarRequestManager(data.calendar_request,{
   eventsOAuthAvailable:!!data.events_oauth_available,
   issueCalendarRequest:input=>call(path+'/google/request','POST',input),
   revokeCalendarRequest:()=>call(path+'/google/request','DELETE',{}),
   reloadCalendarRequest:async()=>{const next=await call(path);if(current===generation)renderState(next);return next.calendar_request},
  }))
 }catch(error){if(current===generation)status.textContent=error.message}
}
try{
 const session=await call('/session')
 if(session.actor.role!=='admin')throw new Error('マスターの管理権限が必要です。')
 const requested=new URLSearchParams(location.search).get('store')
 select.replaceChildren(...session.stores.map(s=>new Option(s.name,s.id)))
 if(session.stores.some(s=>s.id===requested))select.value=requested
 select.onchange=draw
 await draw()
}catch(error){status.textContent=error.message;select.disabled=true;back.href=workspace?workspace+'/master/':'/master/'}
