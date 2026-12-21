import {drawAuthentication} from '/static/platform-authentication.mjs'
import {platformApi} from '/static/platform-api.mjs'
import {mountTour} from '/static/tour.mjs'
import {mountPiyomaru} from '/static/piyomaru.mjs'
import {mountStoreHealth,healthDestination} from '/static/store-health.mjs'

const notice = document.querySelector('#notice')
const tenants = document.querySelector('#tenants')
const logout = document.querySelector('#logout')

function report(error) {
  notice.textContent = error.message
  notice.classList.add('error')
}
function element(tag,text,className) {
  const node=document.createElement(tag)
  if (text) node.textContent=text
  if (className) node.className=className
  return node
}

logout.onclick = async()=>{
  logout.disabled=true
  try {
    await platformApi('/logout','POST')
    location.replace('/platform/')
  } catch (error) { report(error) }
  finally { logout.disabled=false }
}

const tenantStages = {
  master_pending:'招待の有効化待ち',registered:'登録直後',setting:'設定中',verified:'LINE接続の確認済み',
}
const lineStages = {
  unknown:'状況未登録',uncreated:'LINE未開設',waiting:'店舗からの招待待ち',received:'招待を受領',
  setting:'設定中',verified:'送受信確認済み',
}
const date = value => new Intl.DateTimeFormat('ja-JP',{dateStyle:'short',timeStyle:'short',timeZone:'Asia/Tokyo'})
  .format(new Date(value))

const registrationForm = document.querySelector('#registration-form')
const selector=document.querySelector('#agency-select')
const directoryDetail=document.querySelector('#agency-directory-detail')
let records=[],selectedId='',teamVersion=0,health,registrationKey
const storageKey='night-platform-selected-agency'
function good(message){notice.textContent=message;notice.classList.remove('error')}
function button(text,fn,cls='secondary'){const b=element('button',text,cls);b.type='button';b.onclick=fn;return b}
function invitationCard(root,info,company){
  const label=element('label','本人専用の招待リンク')
  const input=document.createElement('input');input.type='text';input.readOnly=true;input.value=info.url;input.autocomplete='off';label.append(input)
  root.replaceChildren(element('strong',company+' · 法人ID '+(info.login_id??records.find(r=>r.id===selectedId)?.slug??'')),
    element('p',info.email+' ｜ 有効期限 '+date(info.expires_at),'muted'),label,
    button('招待リンクをコピー',async()=>{try{await navigator.clipboard.writeText(info.url);good('本人専用の招待リンクをコピーしました。')}catch{input.focus();input.select();good('リンクを選択しました。コピーして本人に渡してください。')}}),
    element('p',info.requires_approval?'本人登録後、この画面でマスターの有効化を行ってください。':'本人がリンクから登録したら、そのまま法人IDでログインできます。','muted'),
    element('p','招待リンクは24時間有効・一度限り使用できます。対象者本人にのみ共有してください。','muted'))
  root.hidden=false
}
registrationForm.onsubmit = async event => {
  event.preventDefault()
  const submit=registrationForm.querySelector('button[type=submit]')
  const formData=new FormData(registrationForm)
  const data={legal_name:String(formData.get('legal_name')).trim(),email:String(formData.get('email')).trim(),
    password_only:formData.get('login_policy')==='password'}
  const id=String(formData.get('slug')).trim(),store=String(formData.get('store_name')).trim()
  if(id)data.slug=id
  if(store)data.store_name=store
  const fingerprint=JSON.stringify(data)
  if(registrationForm.attempt!==fingerprint){registrationForm.attempt=fingerprint;registrationKey=crypto.randomUUID()}
  submit.disabled=true
  try{
    const result=await platformApi('/agencies','POST',data,registrationKey)
    await reloadTenants(result.tenant.id)
    invitationCard(document.querySelector('#registration-result'),{...result.invitation,login_id:result.tenant.slug},result.tenant.legal_name)
    registrationForm.reset();registrationForm.attempt=null
    good('代理店を登録し、法人IDと代表マスターの招待リンクを発行しました。')
    await Promise.all([loadProgress(),health?.reload()])
  }catch(error){report(error)}finally{submit.disabled=false}
}
const progressList = document.querySelector('#registration-progress')
async function loadProgress() {
  const tenants = await platformApi('/registrations/progress')
  progressList.replaceChildren(...tenants.map(entry=>{
    const row = element('li',null,'record')
    const head = element('div',null,'onboarding-store')
    head.append(element('strong',entry.tenant.legal_name),
      element('span','法人ID '+entry.tenant.slug,'muted'),
      element('span',tenantStages[entry.stage] ?? entry.stage,'status'+(entry.stage==='verified'?' good':'')))
    if (entry.master) head.append(element('span',
      'マスター '+entry.master.email+' · '+(entry.master.activated?'有効化済':'招待中'),'muted'))
    if(entry.master?.co_email)head.append(element('span','兼任マスター '+entry.master.co_email+' · 有効化済','muted'))
    if(entry.master?.third_email)head.append(element('span','兼任マスター '+entry.master.third_email+' · 有効化済','muted'))
    row.append(head)
    for (const store of entry.stores) {
      const line = element('div',null,'onboarding-store')
      line.append(element('span',store.name),
        element('span','LINE: '+(lineStages[store.line_stage] ?? store.line_stage),'muted'),
        element('span',store.setup.completed ? 'セットアップ完了'
          : 'セットアップ '+store.setup.confirmed+'/'+store.setup.total,'muted'))
      row.append(line)
    }
    const form = document.createElement('form')
    const label = element('label','代表マスターに指定する有効な管理者のメールアドレス')
    const input = document.createElement('input')
    input.type = 'email'
    input.required = true
    input.maxLength = 254
    label.append(input)
    const submit = element('button','この人をマスターに指定')
    submit.type = 'submit'
    form.append(label,submit)
    form.onsubmit = async event => {
      event.preventDefault()
      if(!window.confirm('代表マスターを変更します。兼任マスターはそのままです。新しい招待や引き継ぎは「契約店舗の管理を開く」→「マスター管理・引き継ぎ」を使用できます。実行しますか？'))return
      submit.disabled = true
      try {
        const result = await platformApi('/registrations/'+entry.tenant.id+'/master','POST',{address:input.value})
        notice.textContent = result.changed
          ? '代表マスターを指定しました。交代対象の前任者のログインを終了しました。'
          : 'すでにその人がマスターです。'
        notice.classList.remove('error')
        await loadProgress()
      } catch (error) { report(error) }
      finally { submit.disabled = false }
    }
    row.append(form)
    return row
  }))
}
document.querySelector('#progress-refresh').onclick = () => loadProgress().catch(report)

async function enterTenant(id,store){
  const result=await platformApi('/tenants/'+id+'/enter','POST')
  location.assign(result.url+(store?'?store='+encodeURIComponent(store):''))
}
function drawTenantList(){
  selector.replaceChildren(new Option('代理店を選択',''),...records.map(r=>new Option(r.legal_name+' · '+r.slug+'（'+r.stores+'店舗）',r.id)))
  selector.value=selectedId
  tenants.replaceChildren()
  const current=records.find(r=>r.id===selectedId)
  const drawModes=()=>drawAuthentication(records,selectedId,id=>{selector.value=id;selector.onchange()},reloadTenants)
  if(!current){drawModes();tenants.append(element('li','管理する代理店を選択してください。','muted'));return}
  const row=element('li',null,'record'),detail=element('div',null,'onboarding-store')
  detail.append(element('strong',current.legal_name),element('span','法人ID '+current.slug+' · '+current.stores+'店舗','muted'))
  if(current.stopped)detail.append(element('span','配信停止中','status bad'))
  row.append(detail,button('契約店舗の管理を開く',async()=>{try{await enterTenant(current.id)}catch(error){report(error)}},'primary'))
  if(current.agency){
    const jump=button('パスワード再設定',()=>{
      const section=directoryDetail.querySelector('#master-password-help')
      if(section){section.focus({preventScroll:true});section.scrollIntoView({block:'start'})}
    })
    jump.id='master-password-jump'
    jump.disabled=true
    row.append(jump)
  }
  tenants.append(row)
  drawModes()
}
const roleNames={admin:'全店舗管理マスター',manager:'店舗運用担当者',recruiter:'採用担当者',sales:'営業担当者',reporter:'閲覧担当者'}
async function loadTeam(){
  const selected=selectedId,version=++teamVersion
  const jump=document.querySelector('#master-password-jump')
  if(jump)jump.disabled=true
  directoryDetail.hidden=!selected
  if(!selected){directoryDetail.replaceChildren();return}
  directoryDetail.replaceChildren(element('h2','選択中の代理店'),element('p','読み込んでいます…','muted'))
  try{
    const state=await platformApi('/agencies/'+selected+'/team')
    if(version!==teamVersion||selected!==selectedId)return
    renderTeam(state)
  }catch(error){if(version===teamVersion)report(error)}
}
// A copied link may leave the browser. Never restore its panel from the back/forward cache.
window.addEventListener('pagehide',()=>{
  for(const panel of document.querySelectorAll('.recovery-confirm'))panel.replaceChildren()
})
window.addEventListener('pageshow',event=>{if(event.persisted)loadTeam().catch(report)})
function recoveryActions(item,member,state){
  const events=(member.recovery_history??[]).slice(0,5)
  const labels={issued:'リンク発行',revoked:'無効化',completed:'再設定完了'}
  const controls=element('div',null,'recovery-actions')
  const history=element('details',null,'recovery-history')
  const panel=element('div',null,'recovery-confirm')
  const feedback=element('p',null,'recovery-feedback')
  feedback.setAttribute('role','status')
  feedback.tabIndex=-1
  panel.hidden=true
  let active=member.active_recovery, expiryTimer
  const current=()=>state.company.id===selectedId&&item.isConnected
  function message(text,error=false){
    feedback.textContent=text
    feedback.classList.toggle('error',error)
  }
  function closePanel(){
    panel.hidden=true
    panel.replaceChildren()
    controls.hidden=false
  }
  function update(){
    clearTimeout(expiryTimer)
    closePanel()
    const label=active?'再設定リンクを再発行':'パスワード再設定リンクを発行'
    const issue=button(label,()=>confirmAction('issue'),'primary')
    issue.setAttribute('aria-label',label+'　'+member.email)
    controls.replaceChildren(issue)
    if(active){
      controls.append(element('small','有効期限　'+date(active.expires_at)+'（日本時間）','muted'),
        button('リンクを無効にする',()=>confirmAction('revoke')))
      expiryTimer=setTimeout(()=>{
        if(!current())return
        active=null
        update()
        message('有効期限を過ぎました。必要に応じて新しいリンクを発行してください。')
      },Math.max(0,Date.parse(active.expires_at)-Date.now()))
    }
    history.replaceChildren(element('summary','発行・再設定履歴'+(events.length?'（直近'+events.length+'件）':'')))
    if(!events.length)history.append(element('p','まだ履歴はありません。','muted'))
    for(const event of events)history.append(element('p',date(event.at)+'　'+labels[event.status]))
    controls.append(history)
  }
  function showPanel(...nodes){
    message('')
    controls.hidden=true
    panel.replaceChildren(element('strong',state.company.legal_name+'（'+state.company.slug+'）'),
      element('p',member.email,'recovery-target'),...nodes)
    panel.hidden=false
  }
  function showLink(result){
    const hint=element('p','本人だけに個別のトークなどで渡してください。閉じるとリンクは再表示できません。','muted')
    const actions=element('div',null,'actions')
    const manual=element('input')
    manual.type='text'
    manual.readOnly=true
    manual.autocomplete='off'
    manual.hidden=true
    manual.setAttribute('aria-label','手動コピー用の再設定リンク')
    const copy=button('再設定リンクをコピー',async()=>{
      if(!current()||active?.link_id!==result.link_id)return
      try{
        await navigator.clipboard.writeText(result.url)
        if(!copy.isConnected)return
        manual.hidden=true
        manual.value=''
        message('コピーしました。対象者本人だけに渡してください。')
      }catch{
        if(!copy.isConnected)return
        manual.value=result.url
        manual.hidden=false
        manual.focus()
        manual.select()
        message('自動コピーできませんでした。選択されたリンクを手動でコピーしてください。')
      }
    },'primary')
    actions.append(copy,button('閉じる',()=>{
      closePanel()
      message('')
      controls.querySelector('button').focus()
    }))
    showPanel(element('strong','再設定リンクを発行しました'),
      element('p','有効期限　'+date(result.expires_at)+'（日本時間）まで・1回限り'),hint,actions,manual)
    copy.focus()
  }
  function confirmAction(action){
    const revoke=action==='revoke'
    const prior=active?.link_id??null
    const actions=element('div',null,'actions')
    const cancel=button('キャンセル',()=>{
      closePanel()
      controls.querySelector('button').focus()
    })
    const submit=button(revoke?'このリンクを無効にする':prior?'新しいリンクを発行する':'リンクを発行する',async()=>{
      if(submit.disabled||!current())return
      cancel.disabled=submit.disabled=true
      message(revoke?'無効にしています…':'発行しています…')
      try{
        const result=await platformApi('/agencies/'+state.company.id+'/password-reset','POST',
          {action,target:member.id,previous:prior},crypto.randomUUID())
        if(!current())return
        active=revoke?null:{link_id:result.link_id,expires_at:result.expires_at}
        events.unshift({status:revoke?'revoked':'issued',at:result.at})
        events.splice(5)
        update()
        if(revoke){message('リンクを無効にしました。');feedback.focus()}
        else showLink(result)
      }catch(error){
        if(!current())return
        closePanel()
        message(error.unknownResult?'結果を確認できません。「担当者・進捗を更新」で履歴を確認してください。':error.message,true)
        feedback.focus()
      }
    },revoke?'danger':'primary')
    actions.append(submit,cancel)
    showPanel(element('p',revoke?'この人の再設定リンクを無効にします。現在のパスワードは変わりません。':
      (prior?'以前のリンクは無効になります。':'')+'本人専用のリンクを発行します。発行から24時間以内に1回だけ使えます。本人が変更を完了すると、本人の全端末がログアウトします。'),actions)
    cancel.focus()
  }
  item.append(controls,panel,feedback)
  update()
}
function storeIdentity(store){
  const detail=element('div',null,'store-identity')
  const accounts=(store.connections??[]).map(c=>c.label+(c.basic_id?'（'+c.basic_id+'）':'')).join('、')
  detail.append(element('strong',store.name),
    element('small',[store.address,'店舗ID末尾 '+store.id.slice(-8)].filter(Boolean).join(' ・ '),'muted'),
    element('small',accounts?'公式LINE　'+accounts:'公式LINE未接続','muted'))
  if(store.deleted_at)detail.append(element('small',new Date(store.deleted_at).toLocaleDateString('ja-JP',{timeZone:'Asia/Tokyo'})+' 削除','muted'))
  else if(store.auto_enabled&&!store.stopped)detail.append(element('strong','自動配信 ON','status'))
  return detail
}
function confirmStoreChange(company,store,restore){
  if(company.id!==selectedId)return
  const dialog=element('dialog',null,'store-confirm'),title=element('h2',restore?'店舗を復元しますか？':'店舗を削除しますか？')
  title.id='store-change-title'
  dialog.setAttribute('aria-labelledby',title.id)
  const instructions=restore
    ?'店舗を一覧に戻します。配信は停止したままです。取り消した配信や古い予約リンクは復活しません。'
    :'契約店舗の一覧から外し、配信と予約受付を停止します。送信待ちの配信と発行済みの予約リンクは取り消されます。終了前の予約がある店舗は削除できません。'
  dialog.append(title,element('p',company.legal_name+'（法人ID '+company.slug+'）'),storeIdentity(store),
    element('p',instructions),element('p',restore?'設定を確認してから、必要に応じて停止を解除し、自動配信をオンにしてください。':
      '「削除済み店舗」から復元できます。公式LINE・Googleカレンダー自体は残り、連携先と履歴も保持します。同じ公式LINEを別店舗で使う場合は、先に連携を解除してください。','muted'))
  const name=element('input'),reason=element('input')
  name.autocomplete='off';name.maxLength=100;reason.maxLength=200
  const nameLabel=element('label','確認のため店舗名「'+store.name+'」を入力')
  nameLabel.append(name)
  const reasonLabel=element('label',restore?'復元する理由':'削除する理由')
  reason.placeholder=restore?'例　操作を取り消すため':'例　テスト終了のため'
  reasonLabel.append(reason)
  const tools=element('div',null,'actions'),feedback=element('p',null,'error')
  feedback.setAttribute('role','alert')
  let busy=false,attempt
  const cancel=button('キャンセル',()=>dialog.close())
  const submit=button(restore?'復元を確定':'削除を確定',async()=>{
    if(busy||!valid()||selectedId!==company.id)return
    busy=true;submit.disabled=cancel.disabled=true;feedback.textContent=''
    name.disabled=reason.disabled=true
    const data={action:restore?'restore':'delete',name:name.value.trim(),revision:store.revision,connections:store.connections.map(c=>c.id),reason:reason.value.trim()}
    if(attempt?.reason!==data.reason)attempt={reason:data.reason,key:crypto.randomUUID()}
    try{
      await platformApi('/agencies/'+company.id+'/stores/'+store.id+'/archive','POST',data,attempt.key)
    }catch(error){
      busy=false;name.disabled=reason.disabled=cancel.disabled=false
      update();feedback.textContent=error.message;return
    }
    dialog.close()
    const message=store.name+(restore?' を復元しました。配信は停止中です。':' を削除しました。「削除済み店舗」から復元できます。')
    try{
      await Promise.all([reloadTenants(),loadProgress(),health?.reload()])
      if(selectedId!==company.id)return
      const note=element('p',message,'store-feedback')
      note.setAttribute('role','status');note.tabIndex=-1
      directoryDetail.querySelector('h3')?.after(note)
      note.focus()
    }catch{report(new Error(message+'「一覧を更新」を押してください。'))}
  },restore?'primary':'danger')
  const valid=()=>name.value.trim()===store.name&&reason.value.trim().length>0
  const update=()=>{submit.disabled=busy||!valid();feedback.textContent=name.value&&name.value.trim()!==store.name?'店舗名が一致しません。':''}
  name.oninput=reason.oninput=update;update()
  tools.append(cancel,submit)
  dialog.append(nameLabel,reasonLabel,feedback,tools)
  dialog.oncancel=e=>{if(busy)e.preventDefault()}
  dialog.onclose=()=>dialog.remove()
  document.body.append(dialog)
  dialog.showModal()
}
function renderStores(root,state){
  const {company,stores,deleted_stores:deleted=[]}=state
  const list=element('ul',null,'onboarding-list')
  for(const store of stores){
    const row=element('li',null,'record store-row'),actions=element('div',null,'actions')
    actions.append(button('店舗管理を開く',async()=>{try{await enterTenant(company.id,store.id)}catch(e){report(e)}}))
    if(store.revision&&store.connections)actions.append(button('店舗を削除',()=>confirmStoreChange(company,store,false),'secondary store-remove'))
    row.append(storeIdentity(store),actions);list.append(row)
  }
  if(!stores.length)list.append(element('li','契約店舗は未登録です。マスターが登録後に追加できます。','muted'))
  root.append(list)
  if(deleted.length){
    const trash=element('details',null,'store-trash'),removed=element('ul',null,'onboarding-list')
    trash.append(element('summary','削除済み店舗（'+deleted.length+'）'),removed)
    for(const store of deleted){
      const row=element('li',null,'record store-row')
      row.append(storeIdentity(store),button('店舗を復元',()=>confirmStoreChange(company,store,true)))
      removed.append(row)
    }
    root.append(trash)
  }
}
function renderTeam(state){
  const id=state.company.id,root=directoryDetail
  const result=element('div',null,'record stack');result.hidden=true
  const heading=element('div',null,'onboarding-store')
  heading.append(element('strong',state.company.legal_name),element('span','法人ID '+state.company.slug,'muted'),
    element('span','全店舗管理 '+state.master_count+'/'+state.master_limit+'名','status'))
  root.replaceChildren(element('h2','代理店別の店舗・担当者管理'),heading,element('h3','契約店舗（'+state.stores.length+'）'))
  renderStores(root,state)
  root.append(button('契約店舗の管理を開く',async()=>{try{await enterTenant(id)}catch(e){report(e)}},'primary'),element('h3','担当者・招待の状況'))
  if(state.company.agency){
    const help=element('div',null,'recovery-help')
    help.id='master-password-help'
    help.tabIndex=-1
    help.append(element('strong','パスワードを忘れたとき'),
      element('p','登録メールで本人を確認し、再設定リンクを発行してコピーします。初回登録前の方には招待リンクを再発行してください。'))
    root.append(help)
    const jump=document.querySelector('#master-password-jump')
    if(jump)jump.disabled=false
  }
  const inviteList=element('ul',null,'onboarding-list directory-members')
  const issue=async(data,control,idem=crypto.randomUUID())=>{
    control.disabled=true
    try{
      const info=await platformApi('/agencies/'+id+'/invite','POST',data,idem)
      if(selectedId===id){await loadTeam();const out=directoryDetail.querySelector('[data-invite-result]');if(out&&selectedId===id){invitationCard(out,{...info,login_id:state.company.slug},state.company.legal_name)}}
      good('本人専用の招待リンクを発行しました。')
      await loadProgress()
      return true
    }catch(e){report(e);return false}finally{control.disabled=false}
  }
  // Keep current masters directly under the shortcut even in agencies with many staff.
  const canReset=member=>state.company.agency&&member.role==='admin'&&member.is_master&&member.activated&&!member.disabled
  const ordered=[...state.members].sort((a,b)=>Number(canReset(b))-Number(canReset(a)))
  for(const member of ordered){
    const item=element('li',null,'record stack'),line=element('div',null,'onboarding-store')
    const status=member.disabled?'無効':member.is_pending&&member.activated?'本人登録済・有効化待ち':member.in_pair&&!member.is_master&&member.activated?'引き継ぎ承認待ち':member.activated?(member.role==='admin'&&!member.is_master?'権限なし':'有効'):member.expires_at&&Date.parse(member.expires_at)>Date.now()?'招待中':'期限切れ・未登録'
    line.append(element('strong',member.email),element('span',roleNames[member.role]??member.role,'muted'),element('span',status,'status'+(status==='有効'?' good':'')))
    item.append(line)
    if(canReset(member))recoveryActions(item,member,state)
    if(member.role!=='admin')item.append(element('p','担当店舗：'+member.stores.map(s=>state.stores.find(st=>st.id===s)?.name??'割当店舗').join('、'),'muted'))
    if(state.company.agency&&!member.disabled&&!member.activated&&!member.in_pair&&(member.is_master||member.is_pending&&state.pending_mode==='add'||['manager','recruiter'].includes(member.role))){
      const reissue=button('招待リンクを再発行',()=>issue({email:member.email,role:member.role==='admin'?'master':member.role,stores:member.role==='admin'?[]:member.stores},reissue));item.append(reissue)
    }
    if(state.company.agency&&member.is_pending&&member.activated&&!member.disabled&&state.pending_mode==='add'){
      const approve=button('全店舗管理を有効にする',async()=>{
        if(!confirm(member.email+' をこの法人の全店舗管理マスターに追加します。既存マスターは維持します。'))return
        approve.disabled=true
        try{await platformApi('/agencies/'+id+'/approve','POST',{target:member.id});good('この法人のマスターを有効化しました。');await Promise.all([loadTeam(),loadProgress()])}catch(e){report(e)}finally{approve.disabled=false}
      },'primary');item.append(approve)
    }
    inviteList.append(item)
  }
  if(!state.members.length)inviteList.append(element('li','担当者は未登録です。','muted'))
  root.append(inviteList,button('担当者・進捗を更新',()=>Promise.all([loadTeam(),loadProgress()]).catch(report)))
  if(!state.company.agency){root.append(element('p','従来の法人です。既存の権限を変更せず、契約店舗の管理画面から運用してください。','muted'));return}
  root.append(element('h3','担当者への招待リンクを発行'))
  const form=document.createElement('form');form.className='stack'
  const emailLabel=element('label','担当者のメールアドレス'),emailInput=document.createElement('input')
  emailInput.name='email';emailInput.type='email';emailInput.maxLength=254;emailInput.required=true;emailInput.autocomplete='off';emailLabel.append(emailInput)
  const roleLabel=element('label','権限'),roleSelect=document.createElement('select')
  roleSelect.name='role';roleSelect.append(new Option('全店舗管理マスター（最大3名）','master'),new Option('店舗運用担当者（選択店舗のみ）','manager'),new Option('採用担当者（選択店舗のみ）','recruiter'));roleLabel.append(roleSelect)
  const fields=element('fieldset');fields.append(element('legend','担当店舗'))
  for(const store of state.stores){const label=element('label',store.name,'check'),check=document.createElement('input');check.type='checkbox';check.name='stores';check.value=store.id;label.prepend(check);fields.append(label)}
  if(!state.stores.length)fields.append(element('p','店舗を登録してから担当者を招待してください。','muted'))
  const hint=element('p',null,'muted')
  const submit=element('button','選択中の法人で招待リンクを発行','primary');submit.type='submit'
  function roleChanged(){
    const master=roleSelect.value==='master';fields.hidden=master;fields.disabled=master
    hint.textContent=master?(state.master_count>=state.master_limit?'現在は3名の上限です。交代は契約店舗の管理画面で行います。':state.pair_pending||state.pending_mode?'進行中の招待・引き継ぎを完了してから追加してください。':'追加マスターは本人登録後に有効化します。'):'選択した店舗のみにアクセスできます。認証アプリの設定が必要です。'
    submit.disabled=master?(state.master_count>=state.master_limit||state.pair_pending||!!state.pending_mode):!state.stores.length
  }
  roleSelect.onchange=roleChanged;roleChanged()
  let invitationAttempt=null
  form.onsubmit=async event=>{
    event.preventDefault()
    const data={email:emailInput.value.trim(),role:roleSelect.value,stores:roleSelect.value==='master'?[]:[...fields.querySelectorAll('input:checked')].map(x=>x.value)}
    if(data.role!=='master'&&!data.stores.length){report(new Error('担当店舗を選択してください。'));return}
    const signature=JSON.stringify(data);if(invitationAttempt?.signature!==signature)invitationAttempt={signature,key:crypto.randomUUID()}
    if(await issue(data,submit,invitationAttempt.key))invitationAttempt=null;else roleChanged()
  }
  result.dataset.inviteResult='true';root.append(form,result);form.append(emailLabel,roleLabel,fields,hint,submit)
  if(state.pair_pending||state.pending_mode==='replace')root.append(element('p','引き継ぎ中の担当者は「契約店舗の管理を開く」→「マスター管理・引き継ぎ」で操作してください。','muted'))
}
async function reloadTenants(preferred){
  records=await platformApi('/tenants')
  const candidate=preferred||selectedId||sessionStorage.getItem(storageKey)||records[0]?.id
  selectedId=records.some(r=>r.id===candidate)?candidate:records[0]?.id??''
  if(selectedId)sessionStorage.setItem(storageKey,selectedId)
  drawTenantList();await loadTeam()
}
document.querySelector('#agency-refresh').onclick=()=>Promise.all([reloadTenants(),loadProgress(),health?.reload()]).catch(report)
selector.onchange=()=>{selectedId=selector.value;if(selectedId)sessionStorage.setItem(storageKey,selectedId);drawTenantList();document.querySelector('#registration-result').hidden=true;loadTeam().catch(report)}
try{
  const [{actor}]=await Promise.all([platformApi('/session'),reloadTenants()])
  document.querySelector('#account').textContent=actor.organization+' · '+actor.display_name
  mountPiyomaru('platform')
  if(!records.length)notice.textContent='管理を担当する会社が登録されていません。'
  mountTour('platform')
  health=mountStoreHealth(document.getElementById('platform-health'),{
    load:()=>platformApi('/store-health'),
    probe:row=>platformApi('/store-health/'+row.tenant+'/'+row.id+'/probe','POST',{}),
    accept:(row,data)=>platformApi('/store-health/'+row.tenant+'/'+row.id+'/acceptance','POST',data),
    open:async(row,destination)=>{try{await platformApi('/tenants/'+row.tenant+'/enter','POST');sessionStorage.setItem(storageKey,row.tenant);location.assign('/platform/tenants/'+row.tenant+healthDestination(row,destination,true))}catch(e){report(e)}},
    diagnose:row=>window.dispatchEvent(new CustomEvent('npl:piyomaru-diagnose',{detail:{store:row.id}}))
  })
  window.addEventListener('npl:piyomaru-store-created',()=>Promise.all([reloadTenants(),loadProgress(),health?.reload()]).catch(report))
  await loadProgress()
}catch(error){report(error)}
