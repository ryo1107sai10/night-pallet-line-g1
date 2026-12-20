import {platformApi} from './platform-api.mjs'
const section=document.querySelector('#agency-authentication')
const overview=document.querySelector('#authentication-overview')
const stamp=value=>new Date(value).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo',dateStyle:'short',timeStyle:'short'})
function el(tag,text,cls){
  const node=document.createElement(tag)
  if(text)node.textContent=text
  if(cls)node.className=cls
  return node
}
function button(text,fn,cls='secondary'){
  const b=el('button',text,cls);b.type='button';b.onclick=fn;return b
}
const modes={password:'パスワードのみ',mfa:'2段階認証',mixed:'担当者ごとに異なる'}
function badge(person){
  const key=person.password_only?'password':person.individual_exemptions?'mixed':'mfa'
  return el('span',modes[key],'factor-badge '+key)
}
let version=0
function close(){
  version++
  section.hidden=true
  section.replaceChildren()
}
window.addEventListener('pagehide',close)
// Keep floating helpers clear of the controls while the panel is in view on phones.
if('IntersectionObserver' in window){
  new IntersectionObserver(([entry])=>document.body.classList.toggle('factor-in-view',entry.isIntersecting)).observe(section)
}
export function drawAuthentication(records,selected,select,refresh){
  close()
  const list=el('div',null,'factor-list')
  const agencies=records.filter(row=>row.agency)
  const summary=el('summary','代理店別の認証方式一覧（'+agencies.length+'社）')
  for(const agency of agencies){
    const row=el('div',null,'factor-row')
    row.append(el('strong',agency.legal_name+' ／ '+agency.slug),badge(agency),button('認証設定を開く',()=>{
      overview.open=false
      if(agency.id!==selected)select(agency.id)
      document.querySelector('#authentication-open')?.click()
    }))
    list.append(row)
  }
  overview.replaceChildren(summary,list)
  const company=agencies.find(row=>row.id===selected)
  if(!company)return
  const open=button('2段階認証の設定',()=>load(company.id,refresh))
  open.id='authentication-open'
  const row=document.querySelector('#tenants .record')
  row.querySelector('.onboarding-store').append(badge(company))
  row.append(open)
}
const events={issue:'登録リンク発行',replace_link:'再登録リンク発行',revoke:'リンク・準備を取り消し',ready:'本人の登録完了',replaced:'認証アプリ再登録完了',enable:'2段階認証を有効化',disable:'2段階認証を解除'}
async function load(id,refresh,result){
  const current=++version,path='/agencies/'+id+'/authentication'
  section.hidden=false
  const heading=el('div',null,'factor-row')
  heading.append(el('h2','代理店マスターの2段階認証'),button('状態を更新',()=>load(id,refresh)),button('設定を閉じる',close))
  const info=el('div'),controls=el('div'),panel=el('div'),note=el('p','読み込み中…','muted')
  note.setAttribute('role','status')
  section.replaceChildren(heading,info,note,panel,controls)
  if(result?.link){
    const field=el('input')
    field.readOnly=true;field.value=result.link;field.setAttribute('aria-label','認証アプリ用の本人専用リンク')
    const msg=el('p',null,'muted')
    panel.className='factor-form'
    panel.append(el('strong',result.email+' にだけ渡してください'),el('p',stamp(result.expires_at)+' まで・1回限り。自動送信はありません。閉じると再表示できません。'),
      field,button('認証リンクをコピー',async()=>{
        try{await navigator.clipboard.writeText(field.value);msg.textContent='コピーしました。本人に個別に渡してください。'}
        catch{field.focus();field.select();msg.textContent='選択されたリンクを手動でコピーしてください。'}
      },'primary'),button('リンクを隠す',()=>{panel.replaceChildren();panel.className=''}),msg)
  }
  section.scrollIntoView({block:'start'})
  let state
  try{state=await platformApi(path)}catch(e){note.textContent=e.message;return}
  if(version!==current)return
  const {company,masters,blocked,history}=state
  const pending=masters.filter(m=>!m.required)
  const ready=pending.filter(m=>m.ready)
  const status=company.password_only?'password':pending.length?'mixed':'mfa'
  info.append(el('h3',company.legal_name+'（'+company.slug+'）'),el('span','現在の設定 ／ '+modes[status],'factor-badge '+status))
  note.textContent=result?.message||''
  if(blocked)info.append(el('p','マスターの招待・引き継ぎを完了すると設定できます。','factor-warning'))
  else if(pending.length)info.append(el('p','準備完了 '+ready.length+' / '+pending.length+'名。対象者ごとに登録リンクを渡し、全員の登録後に「状態を更新」を押します。有効化まで今の方法でログインできます。'))
  else info.append(el('p','機種変更や紛失時は本人確認後に再登録リンクを渡します。本人が新しいアプリで登録を終えるまで、従来の認証は有効です。'))
  const confirm=el('div')
  controls.append(confirm)
  function check(action,member){
    const issue=action==='issue',revoke=action==='revoke',off=action==='disable'
    const title=issue?(member.required?'認証アプリの再登録リンクを発行':'認証アプリの登録リンクを発行'):revoke?'登録の取り消し':off?'2段階認証をオフにする':'2段階認証をオンにする'
    const needsCode=!revoke&&(!issue||member.required)
    const form=el('form',null,'factor-form')
    const person=member?.email||'全マスター '+masters.length+'名'
    form.append(el('h3',title),el('strong',company.legal_name+' ／ '+company.slug+' ／ '+person))
    const warning=issue?'24時間有効です。以前の登録リンクや準備中の設定は無効になります。本人が現在のパスワードで登録します。'+(member.required?'再登録が完了すると、この人の旧端末のコードとログインは無効になります。':''):
      revoke?'この人の登録リンクと準備中の設定を取り消します。現在のログイン方法は変わりません。':
      (off?'以後、パスワードだけでログインできるようになります。':'次回から各自の認証アプリの6桁が必要です。')+
      'この代理店の全マスターがログアウトし、未使用のパスワード再設定・認証登録リンクも無効になります。'
    form.append(el('p',warning))
    const code=el('input')
    if(needsCode){
      const label=el('label','監督者ご本人の6桁コード（使用済みの場合は次のコードを入力）')
      code.inputMode='numeric';code.autocomplete='one-time-code';code.required=true;code.pattern='[0-9]{6}';code.maxLength=6
      label.append(code);form.append(label)
    }
    const error=el('p',null,'error');error.setAttribute('role','alert')
    const submit=el('button',issue?'本人専用リンクを発行する':revoke?'取り消しを確定':off?'オフに変更する':'オンに変更する',off?'danger':'primary')
    submit.type='submit'
    const cancel=button('キャンセル',()=>confirm.replaceChildren())
    form.append(submit,cancel,error)
    form.onsubmit=async e=>{
      e.preventDefault()
      if(version!==current||submit.disabled)return
      submit.disabled=cancel.disabled=true
      const payload={action,version:state.version,...(member?{target:member.id}:{}),...(needsCode?{code:code.value}:{})}
      code.value=''
      try{
        const out=await platformApi(path,'POST',payload,crypto.randomUUID())
        if(version!==current)return
        if(!member){await refresh(id);if(document.querySelector('#agency-select').value!==id)return}
        await load(id,refresh,{...out,message:issue?'本人専用リンクを発行しました。':revoke?'登録準備を取り消しました。':'認証方式を変更しました。'})
      }catch(e){error.textContent=e.message;submit.disabled=cancel.disabled=false}
    }
    panel.replaceChildren();panel.className=''
    confirm.replaceChildren(form);form.scrollIntoView({block:'center'})
    if(needsCode)code.focus({preventScroll:true})
  }
  for(const m of masters){
    const row=el('div',null,'factor-row')
    const identity=el('div')
    identity.append(el('strong',m.email),el('p',m.required?'2段階認証':'パスワードのみ','muted'))
    if(m.link_id)identity.append(el('p',(m.ready?'準備完了・有効化待ち':m.required?'再登録待ち':'本人の登録待ち')+' ／ '+stamp(m.expires_at)+'まで','muted'))
    row.append(identity)
    if(!blocked)row.append(button(m.required?'認証アプリの再登録リンクを発行':m.link_id?'登録リンクを再発行':'登録リンクを発行',()=>check('issue',m)))
    if(m.link_id)row.append(button(m.ready?'準備を取り消す':'登録リンクを無効にする',()=>check('revoke',m)))
    controls.append(row)
  }
  const actions=el('div',null,'actions')
  if(!blocked){
    if(pending.length){
      const on=button('2段階認証をオンにする',()=>check('enable'),'primary')
      on.disabled=pending.length!==ready.length
      actions.append(on)
    }
    if(!company.password_only&&company.can_disable)actions.append(button('2段階認証をオフにする',()=>check('disable')))
  }
  const historyBox=el('details',null,'factor-log')
  historyBox.append(el('summary','認証方式の変更履歴（直近30件）'))
  if(!history.length)historyBox.append(el('p','まだ変更はありません。'))
  for(const h of history){
    const row=el('div',null,'factor-event')
    row.append(el('strong',events[h.operation.split('.').at(-1)]||'認証設定の変更'),
      el('span',stamp(h.at)+' ／ '+h.operator+' ／ '+(h.email||'全マスター')),
      el('span',h.before===h.after?'方式変更なし':modes[h.before]+' → '+modes[h.after]))
    historyBox.append(row)
  }
  controls.append(actions,historyBox)
}
