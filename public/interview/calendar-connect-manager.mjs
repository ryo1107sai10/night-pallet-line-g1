const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text)n.textContent=text;if(cls)n.className=cls;return n}
const button=(text)=>{const b=el('button',text);b.type='button';return b}
export function drawCalendarRequestManager(initial,controls){
  const card=el('div',null,'calendar-picker-card stack')
  card.id='google-calendar-request'
  const title=el('strong','店舗責任者に連携を依頼する')
  const help=el('p','相手は管理画面へのログイン不要。Googleアカウントで本人認証し、使用するカレンダーを選ぶだけです。')
  const status=el('p',null,'muted');status.setAttribute('role','status')
  const form=el('form',null,'stack')
  const label=el('label','連携する方のGoogleメールアドレス','field')
  const email=el('input');email.type='email';email.required=true;email.maxLength=254;email.autocomplete='off';email.placeholder='store@example.com';label.append(email)
  const writeLabel=el('label',' 面談予約をGoogleにも登録する')
  const write=el('input');write.type='checkbox';write.checked=!!controls.eventsOAuthAvailable;writeLabel.prepend(write)
  const issue=el('button','Googleカレンダー連携依頼リンクを発行','primary');issue.type='submit'
  const message=el('p');message.setAttribute('role','status')
  const result=el('div',null,'stack')
  let current=initial,working=false
  const refresh=button('接続状況を更新')
  function draw(){
    result.replaceChildren()
    status.textContent=current?({waiting:'依頼中（未連携）',authorizing:'Google認証中',choosing:'カレンダー選択中',completed:'連携完了',revoked:'依頼取消済み',expired:'期限切れ'}[current.status]??'確認中')+(current.completed_at?' · '+new Date(current.completed_at).toLocaleString('ja-JP'):''):'まだ連携依頼はありません。'
    if(!current?.url)return
    const linkLabel=el('label','店舗責任者へ送る専用リンク','field')
    const link=el('input');link.type='url';link.readOnly=true;link.value=current.url;linkLabel.append(link)
    const expires=el('p','有効期限：'+new Date(current.expires_at).toLocaleString('ja-JP')+' · 1回限り')
    const copy=button('依頼リンクをコピー')
    copy.onclick=async()=>{try{await navigator.clipboard.writeText(link.value);message.textContent='コピーしました。店舗責任者のLINEへ貼り付けて送ってください。'}catch{link.focus();link.select();message.textContent='リンクを選択しました。コピーしてLINEへ貼り付けてください。'}}
    const revoke=button('依頼リンクを無効にする')
    revoke.onclick=()=>act(async()=>{await controls.revokeCalendarRequest();current=await controls.reloadCalendarRequest();message.textContent='依頼を取り消しました。既存の連携は変更していません。';draw()})
    result.append(linkLabel,expires,copy,revoke)
  }
  async function act(fn){
    if(working)return
    working=true;issue.disabled=true;refresh.disabled=true
    try{await fn()}catch(error){message.textContent=error.message||'操作できませんでした。'}
    finally{working=false;issue.disabled=false;refresh.disabled=false}
  }
  form.onsubmit=event=>{
    event.preventDefault()
    if(current?.url&&!confirm('現在の依頼リンクを無効にし、新しいリンクを発行しますか？'))return
    void act(async()=>{current=await controls.issueCalendarRequest({email:email.value.trim(),want_write:write.checked});message.textContent='依頼リンクを発行しました。Google認証が完了するまで既存の連携は変更されません。';draw()})
  }
  refresh.onclick=()=>act(async()=>{current=await controls.reloadCalendarRequest();message.textContent='最新の接続状況を取得しました。';draw()})
  if(initial?.email)email.value=initial.email
  if(initial?.want_write)write.checked=true
  form.append(label,el('p','指定したGoogleアカウントだけが連携できます。リンクは24時間有効です。','muted'),writeLabel,el('p',(controls.eventsOAuthAvailable?'Googleの予定編集を許可するだけで同期できます（メインカレンダー）。共有設定は不要です。':'予定登録を希望する場合のみオンにします。Google側で追加の共有権限が必要です。'),'muted'),issue)
  card.append(title,help,status,form,result,refresh,message);draw()
  return card
}
