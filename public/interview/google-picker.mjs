const groupId=/^[a-z0-9._+%#-]+@group\.calendar\.google\.com$/i
function validId(value){return typeof value==='string'&&value.length<=250&&groupId.test(value)?value.toLowerCase():null}
// Accept a copied ID or the URL of the selected calendar's settings page.
// Google encodes the calendar ID in the path; no third-party URL is fetched.
export function sharedCalendarId(value){
  const text=String(value??'').trim()
  const direct=validId(text)
  if(direct)return direct
  try{
    const url=new URL(text)
    if(url.origin!=='https://calendar.google.com'||url.username||url.password)return null
    const match=/^\/calendar\/(?:u\/\d+\/)?r\/settings\/calendar\/([^/]+)\/?$/.exec(url.pathname)
    if(!match)return null
    const raw=decodeURIComponent(match[1])
    return validId(raw)||(/^[A-Za-z0-9_+\/-]+={0,2}$/.test(raw)?validId(atob(raw.replace(/-/g,'+').replace(/_/g,'/'))):null)
  }catch{return null}
}
export function calendarSettingsUrl(id){
  const safe=validId(id)
  if(!safe)return 'https://calendar.google.com/calendar/u/0/r/settings'
  return 'https://calendar.google.com/calendar/u/0/r/settings/calendar/'+encodeURIComponent(btoa(safe).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''))
}

const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text)n.textContent=text;if(cls)n.className=cls;return n}
export function shareCalendarInstructions(account,id,write=false){
  const box=el('div',null,'calendar-share-help stack')
  const title=el('h3','共有設定が必要な場合')
  const copy=el('button','共有先をコピー');copy.type='button'
  const address=el('input');address.value=account;address.readOnly=true;address.setAttribute('aria-label','共有先のメールアドレス')
  const status=el('p');status.setAttribute('aria-live','polite')
  copy.onclick=async()=>{try{await navigator.clipboard.writeText(account);status.textContent='共有先をコピーしました。'}catch{address.focus();address.select();status.textContent='表示されたメールアドレスを長押ししてコピーしてください。'}}
  const settings=el('a','選んだカレンダーの設定と共有を開く ↗','calendar-action');settings.target='_blank';settings.rel='noopener noreferrer';settings.href=calendarSettingsUrl(id)
  box.append(title,el('p','同じGoogleアカウントで「設定と共有」を開き、下の共有先を'+(write?'「すべての予定の詳細の変更や表示ができます」（上から4番目）に設定':'追加。「予定の表示（時間枠のみ、詳細は非表示）」に設定')+'して保存してください。'),address,copy,settings,el('p','スマホで設定が見えない場合はブラウザのPC版サイト表示に切り替えます。直接開けない場合はGoogleカレンダーの設定で対象の名前を選んでください。設定が済んだらこの画面に戻ります。'),status)
  return {box,settings}
}
export function drawCalendarPicker(root,data,controls){
  const title=el('h2','連携するカレンダーを選ぶ')
  const help=el('p','店舗専用のカレンダー名を選んでください。個人用のメインカレンダーは表示しません。')
  root.replaceChildren(title)
  if(data.store_name)root.append(el('strong','連携する店舗：'+data.store_name,'wrap'))
  root.append(help)
  if(!data.calendars.length){root.append(el('p','選べる店舗用カレンダーがありません。Googleで追加カレンダーを作るか、別のGoogleアカウントで開き直してください。'));return}
  const form=el('form',null,'stack')
  const select=el('select');select.name='calendar';select.required=true;select.id='google-calendar-choice'
  const label=el('label','店舗用カレンダー','field');label.htmlFor=select.id;label.append(select)
  select.append(new Option('選択してください',''),...data.calendars.map(c=>new Option(c.name+(c.id===data.connected_calendar_id?'（連携中）':'')+(data.calendars.filter(x=>x.name===c.name).length>1?' · '+c.id.split('@')[0].slice(-8):''),c.id)))
  const link=el('button','空き時間を確認して連携する','primary');link.disabled=true
  const status=el('p');status.setAttribute('role','status')
  const {box,settings}=shareCalendarInstructions(data.account,'');box.hidden=true
  const role=el('p');role.hidden=true
  select.onchange=()=>{
    const chosen=data.calendars.find(c=>c.id===select.value)
    link.disabled=!chosen;box.hidden=!chosen;role.hidden=!chosen||chosen.can_share
    role.textContent='このカレンダーの共有設定は、Googleカレンダーの管理権限がある方に依頼してください。'
    settings.href=calendarSettingsUrl(chosen?.id)
    status.textContent='';status.className=''
  }
  form.onsubmit=async event=>{
    event.preventDefault()
    const id=select.value
    if(!data.calendars.some(c=>c.id===id))return
    if(data.connected_calendar_id&&data.connected_calendar_id!==id&&!confirm('この店舗の空き状況の照合先を変更します。よろしいですか？'))return
    link.disabled=true;select.disabled=true;status.textContent='空き時間を確認しています…';status.className=''
    try{await controls.connect(id)}catch(error){status.textContent=error.message??'連携できませんでした。';status.className='notice';box.hidden=false}
    finally{select.disabled=false;link.disabled=false}
  }
  form.append(label,link,status,role,box);root.append(form)
}
