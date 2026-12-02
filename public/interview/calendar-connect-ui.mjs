import {jsonFetch,apiError} from '/static/api-client.mjs'
import {shareCalendarInstructions} from './google-picker.mjs'
export const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text)n.textContent=text;if(cls)n.className=cls;return n}
export async function request(action,body={}){
  const res=await jsonFetch('/api/v1/calendar-connect/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  const data=await res.json()
  if(!res.ok)throw apiError(res,data,'操作できませんでした。')
  return data
}
export function showError(status,error){
  status.className='notice'
  status.textContent=(error.message||'連携できませんでした。')+' 元のLINEに届いた依頼リンクをもう一度開いてください。'
}
export function drawPicker(root,status,data){
  status.className=''
  status.textContent='Googleアカウントの本人確認が完了しました。'
  root.replaceChildren(el('h2','連携するカレンダーを選ぶ'),el('strong','連携先店舗：'+data.store_name,'wrap'),el('p','本人が所有するカレンダーから、面接の管理に使うものを選んでください。店舗専用カレンダーをおすすめします。'))
  const form=el('form',null,'stack')
  const label=el('label','Googleカレンダー','field')
  const select=el('select');select.required=true;select.name='calendar';select.id='delegated-calendar-choice';select.setAttribute('aria-label','Googleカレンダー');label.htmlFor=select.id
  select.append(new Option('選択してください',''),...data.calendars.map(c=>new Option((c.primary?'メインカレンダー · ':'')+c.name+(data.calendars.filter(x=>x.name===c.name).length>1?'（'+c.id+'）':''),String(c.choice))))
  label.append(select)
  const help=el('p','')
  const sharing=el('div',null,'stack')
  const done=el('button','このカレンダーを連携する','primary');done.type='submit';done.disabled=true
  const result=el('p');result.setAttribute('role','status')
  select.onchange=()=>{
    const chosen=data.calendars.find(c=>String(c.choice)===select.value)
    done.disabled=!chosen
    sharing.replaceChildren()
    result.textContent=''
    help.textContent=chosen?'予定が入っている時間帯は面接予約を受け付けません。予定の内容は取得しません。':''
    if(chosen&&data.want_write&&data.oauth_events){sharing.append(el('strong','Google本人の予定編集権限で連携します'),el('p','メインカレンダーへの予定登録・変更・取消が有効になります。共有設定は不要です。'))}
    else if(chosen&&data.want_write){sharing.append(el('strong','面談予定の登録も行います'),el('p','店舗のGoogleカレンダーに予約を登録するため、次の共有権限を設定してください。'),shareCalendarInstructions(data.account,chosen.id,true).box)}
  }
  form.onsubmit=async event=>{
    event.preventDefault()
    if(done.disabled)return
    const choice=Number(select.value)
    if(!data.calendars.some(c=>c.choice===choice))return
    done.disabled=true;select.disabled=true;result.textContent='Googleの空き時間と権限を確認しています…'
    try{
      const data=await request('complete',{choice})
      status.className='success';status.textContent='連携が完了しました。'
      root.replaceChildren(el('h2','設定完了'),el('p','Googleの予定と重なる面接枠は自動で受付停止になります。'+(data.write_granted?'面談の登録・変更・キャンセルもGoogleへ順次反映します。':'面談予定の自動登録は別設定です。')),el('p','この依頼リンクは使用済みになりました。画面を閉じて大丈夫です。'))
    }catch(error){result.textContent=error.message||'連携できませんでした。';result.className='notice';done.disabled=false;select.disabled=false}
  }
  form.append(label,help,sharing,done,result);root.append(form)
}
export async function finishReturn(status,root,state,code,oauthError){
  try{
    if(oauthError)throw new Error(oauthError==='disallowed_useragent'?'Google認証はSafariやChromeで開いてください。':oauthError==='admin_policy_enforced'?'Google Workspaceの管理者に利用許可をご確認ください。':'Googleでの許可が完了しませんでした。')
    if(!/^[A-Za-z0-9_-]{43}$/.test(state)||!code)throw new Error('認証の有効期限が切れました。')
    const data=await request('return',{state,code})
    history.replaceState(null,'','/calendar-connect/?continue=1')
    drawPicker(root,status,data)
  }catch(error){showError(status,error)}
}
