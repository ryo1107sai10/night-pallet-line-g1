import {finishReturn} from './calendar-connect-ui.mjs'
import {jsonFetch,apiError} from '/static/api-client.mjs'
import {returnWorkspace,forgetReturnWorkspace} from '/static/workspace-path.mjs'
import {drawCalendarPicker} from './google-picker.mjs'
const params=new URLSearchParams(location.search)
history.replaceState(null,'',location.pathname)
const [store,state,extra]=(params.get('state')??'').split('.')
const code=params.get('code')
const oauthError=params.get('error')
const back=document.querySelector('#back-to-staff')
const status=document.querySelector('#google-status')
const valid=extra===undefined&&/^[a-f0-9-]{36}$/i.test(store)&&/^[A-Za-z0-9_-]{43}$/.test(state)
if(params.get('state')?.startsWith('request.')){
  back.hidden=true
  const picker=document.querySelector('#google-picker');picker.hidden=false
  await finishReturn(status,picker,params.get('state').slice(8),code,oauthError)
}else{
const workspace=returnWorkspace('google',store)
if(valid)back.href=workspace+'/interview/staff.html?store='+encodeURIComponent(store)
try{
  if(oauthError){
    const messages={access_denied:'Googleの許可が取り消されたか、アカウントの利用条件により許可されませんでした。',admin_policy_enforced:'Google Workspace管理者の設定で利用が制限されています。組織の管理者へご確認ください。',disallowed_useragent:'Googleの認証にはChromeまたはSafariなどの通常のブラウザをご利用ください。'}
    throw new Error(messages[oauthError]??'Google認証を完了できませんでした。')
  }
  if(!valid||!code)throw new Error('Googleカレンダーの連携が完了しませんでした。管理画面からやり直してください。')
  const response=await jsonFetch(workspace+'/api/v1/stores/'+encodeURIComponent(store)+'/interviews/availability/google/complete',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({state,code}),
  })
  const data=await response.json()
  if(!response.ok)throw apiError(response,data,'連携できませんでした。')
  if(Array.isArray(data.calendars)){
    status.textContent='Googleからカレンダー一覧を取得しました。連携先を選んでください。'
    const picker=document.querySelector('#google-picker');picker.hidden=false
    drawCalendarPicker(picker,data,{connect:async choice=>{
      const calendar_id=choice.id
      const route=choice.primary?'/primary':'/shared'
      const linked=await jsonFetch(workspace+'/api/v1/stores/'+encodeURIComponent(store)+'/interviews/availability/google'+route,{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({calendar_id,...(choice.primary?{primary_selection:choice.primary_selection}:{})}),
      })
      const result=await linked.json()
      if(!linked.ok)throw apiError(linked,result,'連携できませんでした。')
      if(choice.primary){location.assign(result.url);return}
      forgetReturnWorkspace('google')
      status.textContent='「'+data.calendars.find(c=>c.id===calendar_id).name+'」の空き時間を確認し、'+data.store_name+'に連携しました。'
      status.className='success wrap'
      picker.hidden=true
      back.href+='&google=connected#availability'
    }})
  }else{forgetReturnWorkspace('google');location.replace(back.href+'&google=connected#availability')}
}catch(error){status.textContent=error.message+' 面談枠の管理に戻り、URL・IDから連携する方法もご利用ください。'}

}
