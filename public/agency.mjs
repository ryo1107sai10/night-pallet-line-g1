import {mountBudget} from '/static/line-budget.mjs'
import {jsonFetch,apiError} from './api-client.mjs'
import {setupDraft,compareDraft,restoreDraft} from './agency-conflict.mjs'
import {createAgencyGuide,nextGuideStep,recommendedFeatures} from '/static/agency-guide.mjs'
import {mountDashboard} from '/static/dashboard.mjs'
import {masterTeam} from '/static/master-team.mjs'
import {mountStoreHealth,healthDestination} from '/static/store-health.mjs'

const $=id=>document.getElementById(id)
const status=$('agency-status')
const storeManagementStatus=$('agency-store-management-status')
const recruitmentFeatureLabels={
  interviews_enabled:'対面面談予約',google_calendar_enabled:'Googleカレンダー空き時間照合',
  forms_enabled:'応募フォーム',recruitment_enabled:'応募・選考管理',recruitment_tags_enabled:'採用タグ',
  sources_enabled:'流入分析',rich_menus_enabled:'リッチメニュー',reminders_enabled:'面談確定・リマインド通知',
  waitlist_enabled:'キャンセル待ち',inbox_enabled:'採用LINE受信箱',guest_interviews_enabled:'公開予約',
  token_interviews_enabled:'LINEトークからの予約',interviewers_enabled:'担当者別の面談枠',google_write_enabled:'Googleカレンダーへの予定登録',
}
let storeSetup=null,setupRequest=0
const recoveryDrafts=new Map()
let healthBoard,dashboardMounted=false,sessionInfo,canManage=false,viewMode='easy',guideData=null,guideStep=null,guideLoading=false,guideMessage='',guideError=false,guideRun=0
const modeStorage=()=>sessionInfo?'npl-agency-mode-v1:'+sessionInfo.tenant.id+':'+sessionInfo.actor.id:''
const storeStorage=()=>sessionInfo?'npl-agency-store-v1:'+sessionInfo.tenant.id:''
function readPref(key){try{return localStorage.getItem(key)}catch{return null}}
function writePref(key,value){try{localStorage.setItem(key,value)}catch{}}
function setMode(mode,anchor){
  viewMode=canManage&&mode==='easy'?'easy':'detail';if(canManage){writePref(modeStorage(),viewMode);const url=new URL(location.href);url.searchParams.delete('mode');history.replaceState(null,'',url)}
  $('agency-beginner').hidden=viewMode!=='easy';$('agency-detailed').hidden=viewMode!=='detail';$('agency-mode-easy').setAttribute('aria-pressed',String(viewMode==='easy'));$('agency-mode-detail').setAttribute('aria-pressed',String(viewMode==='detail'))
  if(viewMode==='detail'){
    if(!dashboardMounted&&['admin','manager','recruiter'].includes(sessionInfo?.actor.role)){dashboardMounted=true;mountDashboard($('operations-dashboard'),()=>request('/dashboard'))}
    if(canManage&&!healthBoard)healthBoard=mountStoreHealth($('agency-health'),{load:()=>request('/store-health'),probe:row=>masterCall('/stores/'+row.id+'/health/probe','POST',{}),accept:(row,data)=>masterCall('/stores/'+row.id+'/health/acceptance','POST',data),open:(row,destination)=>location.assign(healthDestination(row,destination,false))})
    if(anchor)requestAnimationFrame(()=>document.querySelector(anchor)?.scrollIntoView({block:'start'}))
  }else if(storeSetup&&(!guideData||guideData.storeId!==storeSetup.id))void loadGuide(storeSetup.id)
}
function drawGuide(){
  if(!canManage||!storeSetup||!guideData||guideData.storeId!==storeSetup.id)return
  const info=storeSetup,journey=guideData.data,selected=$('agency-store').selectedOptions[0]
  createAgencyGuide($('agency-beginner'),{storeName:selected?.textContent??'',storeId:info.id,info,journey,step:guideStep??nextGuideStep(info,journey),message:guideMessage,error:guideError,
    onStep:n=>{guideStep=n;guideMessage='';guideError=false;drawGuide()},onRefresh:()=>{guideMessage='';guideError=false;void loadStoreSetup(info.id)},onDetail:anchor=>setMode('detail',anchor??undefined),onAction:guideAction})
}
async function loadGuide(id){
  const seq=++guideRun;guideLoading=true
  if(!guideData||guideData.storeId!==id){$('agency-beginner').replaceChildren();const p=document.createElement('p');p.className='panel';p.textContent='店舗の設定と進捗を確認しています…';$('agency-beginner').append(p)}
  try{const data=await masterCall('/stores/'+encodeURIComponent(id)+'/recruitment/setup/journey');if(seq!==guideRun||$('agency-store').value!==id)return;guideData={storeId:id,data};drawGuide()}
  catch(error){if(seq===guideRun&&$('agency-store').value===id){const p=document.createElement('p');p.className='panel';p.textContent='設定の読み込みに失敗しました：'+error.message;const retry=document.createElement('button');retry.textContent='もう一度読み込む';retry.className='secondary';retry.onclick=()=>loadGuide(id);p.append(retry);$('agency-beginner').replaceChildren(p)}}finally{if(seq===guideRun)guideLoading=false}
}
const formForKind={features:'agency-store-features',eligibility:'agency-store-eligibility',automation:'agency-store-automation'}
const draftNames={...recruitmentFeatureLabels,verified:'利用適格性',reference:'確認記録',contract:'契約確認',enabled:'自動配信',monthly_limit:'月間上限',reason:'変更理由'}
const displayValue=value=>typeof value==='boolean'?(value?'ON・確認済み':'OFF・未確認'):value===undefined||value===''?'未入力':String(value)
function recoveryButton(text,run){
  const b=document.createElement('button');b.type='button';b.className='secondary';b.textContent=text;b.onclick=run;return b
}
function drawSaveRecovery(id){
  const region=$('agency-save-recovery'),draft=recoveryDrafts.get(id)
  region.replaceChildren();region.hidden=!draft
  if(!draft)return
  const title=document.createElement('h2');title.textContent='保存内容の確認が必要です'
  const intro=document.createElement('p');intro.textContent=draft.unknown?'通信結果が不明です。重複操作を防ぐため、自動で再送しません。現在の設定と入力内容を確認してください。':'他の画面で店舗設定が変更されました。あなたの変更内容を保持しています。最新の状態と照合し、自動では上書きしません。'
  region.append(title,intro)
  if(!storeSetup||storeSetup.id!==id){
    region.append(recoveryButton('最新の設定を読み込む',async()=>{await loadStoreSetup(id);drawSaveRecovery(id)}));return
  }
  const list=document.createElement('ul')
  for(const {key,current,intended} of compareDraft(draft,storeSetup)){
    const row=document.createElement('li');row.textContent=(draftNames[key]??key)+'：現在 '+displayValue(current)+' ／ 入力 '+displayValue(intended);list.append(row)
  }
  if(list.children.length)region.append(list)
  const actions=document.createElement('div');actions.className='actions'
  actions.append(recoveryButton('入力を戻して確認する',()=>{
    if($('agency-store').value!==id||storeSetup?.id!==id)return
    setMode('detail','#agency-store-management')
    const form=$(formForKind[draft.kind]);if(!form)return
    form.closest('details').open=true;restoreDraft(form,draft)
    if(draft.kind==='automation')form.elements.enabled.onchange()
    region.querySelector('p').textContent='入力を戻しました。最新の設定と照合してから、必要に応じて保存してください。'
    form.scrollIntoView({block:'nearest'})
  }),recoveryButton('入力を破棄して最新の設定を使う',async()=>{
    recoveryDrafts.delete(id);await loadStoreSetup(id);drawSaveRecovery(id)
  }))
  region.append(actions)
}
async function recoverSetup(error,state,kind,data){
  if(error.code!=='CONFLICT'&&!error.unknownResult)return false
  if($('agency-store').value!==state.id)return true
  const draft=setupDraft(kind,state,data)
  if(!draft)return false
  recoveryDrafts.set(state.id,{...draft,unknown:error.unknownResult===true})
  guideMessage='';guideError=false
  await loadStoreSetup(state.id)
  if($('agency-store').value===state.id){drawSaveRecovery(state.id);$('agency-save-recovery').scrollIntoView({block:'nearest'})}
  return true
}
async function submitSetup(state,kind,data){
  const root='/stores/'+encodeURIComponent(state.id)
  const path=kind==='eligibility'?root+'/eligibility':root+'/recruitment/setup/'+kind
  return masterCall(path,'PATCH',{revision:state.revision,...data})
}
async function guideAction(action,data){
  const state=storeSetup,id=state?.id;if(!id||$('agency-store').value!==id)throw new Error('対象店舗を選択し直してください。')
  const root='/stores/'+encodeURIComponent(id)
  const current=()=>$('agency-store').value===id
  let kind,payload
  if(action==='eligibility'){kind='eligibility';payload=data}
  else if(action==='features'){kind='features';payload=recommendedFeatures(state.features)}
  else if(action==='tags'&&(!state.features.recruitment_enabled||!state.features.recruitment_tags_enabled)){kind='features';payload={...state.features,recruitment_enabled:true,recruitment_tags_enabled:true}}
  else if(action==='contract'||action==='automation'){
    kind='automation';payload={contract:action==='contract'?data.contract:state.contract_active,enabled:action==='automation'?data.enabled:state.auto_enabled,reason:data.reason}
  }
  try{
    if(kind)await submitSetup(state,kind,payload)
    if(action==='tags')await masterCall(root+'/workflows/recruitment/tags/catalog')
    else if(action==='probe')await masterCall(root+'/health/probe','POST',{})
    else if(action==='acceptance')await masterCall(root+'/health/acceptance','POST',data)
  }catch(error){if(kind&&await recoverSetup(error,state,kind,payload))return;throw error}
  if(!current())return
  recoveryDrafts.delete(id);drawSaveRecovery(id)
  guideMessage=action==='tags'?'採用タグの設定を確認しました。既存のタグ・ルールは上書きしていません。':action==='automation'?(data.enabled?'自動配信をONにしました。内容の公開状態も確認してください。':'自動配信をOFFにしました。'):action==='probe'?'接続状況を再確認しました。結果を各ステップで確認してください。':'店舗設定を保存しました。';guideError=false
  await loadStoreSetup(id)
  healthBoard?.reload()
}
function renderFeatureOptions(settings){
  const box=$('agency-feature-options')
  box.replaceChildren(...Object.entries(recruitmentFeatureLabels).map(([name,label])=>{
    const wrapper=document.createElement('label'),input=document.createElement('input')
    input.type='checkbox';input.name=name;input.checked=settings[name]===true
    wrapper.append(input,document.createTextNode(' '+label));return wrapper
  }))
}
async function loadStoreSetup(id){
  const n=++setupRequest
  guideData=null;storeSetup=null
  storeManagementStatus.textContent=''
  $('agency-store-setup').hidden=true
  try{
    const info=await masterCall('/stores/'+encodeURIComponent(id)+'/recruitment/setup')
    if(n!==setupRequest)return false
    storeSetup={id,...info}
    const store=$('agency-store')
    $('agency-store-setup-name').textContent=store.selectedOptions[0]?.textContent+' の設定'
    $('agency-store-setup-state').textContent=[info.eligible_at?'適格性確認済み':'適格性未確認',info.contract_active?'契約確認済み':'契約未確認',info.auto_enabled?'自動配信有効':'自動配信停止中'].join(' ／ ')
    $('agency-store-eligibility').elements.verified.checked=!!info.eligible_at
    $('agency-store-eligibility').elements.reference.value=''
    renderFeatureOptions(info.features)
    const form=$('agency-store-automation')
    form.elements.contract.checked=info.contract_active
    form.elements.enabled.checked=info.auto_enabled
    form.elements.stop_reason.selectedIndex=0
    form.elements.enabled.onchange=()=>{form.elements.stop_reason.closest('label').hidden=!info.auto_enabled||form.elements.enabled.checked}
    form.elements.enabled.onchange()
    form.elements.enabled.disabled=!info.process_enabled&&!info.auto_enabled
    form.elements.reason.value=''
    $('agency-automation-ready').textContent=info.process_enabled?'配信処理の準備済み。LINE接続・契約・利用条件を確認してから有効化できます。':'配信処理の店舗登録が未完了です。契約と機能設定は先に保存できます。'
    $('agency-store-setup').hidden=false
    if(viewMode==='easy')await loadGuide(id)
    if($('agency-store').value===id)drawSaveRecovery(id)
    return true
  }catch(error){if(n===setupRequest){storeManagementStatus.textContent=error.message;if(viewMode==='easy')$('agency-beginner').textContent='店舗設定を読み込めませんでした。再読み込みしてください。'}return false}
}
async function saveSetup(kind,data){
  const selection=storeSetup
  if(!selection||selection.id!==$('agency-store').value)return
  const buttons=[...$('agency-store-setup').querySelectorAll('button')]
  buttons.forEach(button=>button.disabled=true)
  storeManagementStatus.textContent='保存中…'
  try{
    await submitSetup(selection,kind,data)
    recoveryDrafts.delete(selection.id)
    if(selection.id===$('agency-store').value&&await loadStoreSetup(selection.id)&&selection.id===$('agency-store').value)storeManagementStatus.textContent='店舗設定を保存しました。'
    healthBoard?.reload()
  }catch(error){
    if(selection.id===$('agency-store').value&&!(await recoverSetup(error,selection,kind,data)))storeManagementStatus.textContent=error.message
  }finally{buttons.forEach(button=>button.disabled=false)}
}
async function request(path,method='GET'){
  const response=await jsonFetch('/api/v1'+path,method==='POST'?{
    method,headers:{'Content-Type':'application/json'},body:'{}',
  }:{})
  if(response.status===401){
    location.reload()
    throw new Error('ログインが必要です。')
  }
  const result=await response.json()
  if(!response.ok)throw apiError(response,result,'画面を開けませんでした。')
  return result
}
$('agency-logout').onclick=async()=>{
  try{await request('/auth/logout','POST');location.reload()}
  catch(error){status.textContent=error.message}
}
try{
  const session=await request('/session')
  const store=$('agency-store')
  const options=session.stores.map(item=>new Option(item.name,item.id))
  $('agency-name').textContent=session.tenant.legal_name+'の店舗運用'
  $('agency-account').textContent=session.actor.email
  sessionInfo=session;canManage=session.actor.agency&&session.actor.role==='admin'
  const canManageStores=canManage
  $('agency-store-management').hidden=!canManageStores
  $('agency-mode').hidden=!canManageStores;$('agency-open-create').hidden=!canManageStores;$('agency-detail-nav').hidden=!canManageStores
  $('agency-mode-easy').onclick=()=>setMode('easy');$('agency-mode-detail').onclick=()=>setMode('detail')
  $('agency-open-create').onclick=()=>{const pane=$('agency-create-details');pane.hidden=false;pane.open=true;pane.scrollIntoView({block:'nearest'});pane.querySelector('input')?.focus()}
  const requested=new URLSearchParams(location.search).get('mode'),detailAnchor=/^#(?:agency-(?:health|store-management|steps|interview|tags|acquisition|master|line|forms)|operations-dashboard)$/.test(location.hash)?location.hash:undefined;setMode(requested==='detail'||requested==='easy'?requested:detailAnchor?'detail':readPref(modeStorage())??'easy',detailAnchor)
  if(canManageStores||options.length)$('agency-stores').hidden=false
  if(options.length){
    store.replaceChildren(...options)
    const selected=new URLSearchParams(location.search).get('store')??readPref(storeStorage())
    if(session.stores.some(item=>item.id===selected))store.value=selected
    function renderLinks(){
      guideStep=null;guideData=null;guideMessage='';guideError=false;drawSaveRecovery(store.value);const pending=document.createElement('p');pending.className='panel';pending.textContent='店舗の設定を確認しています…';$('agency-beginner').replaceChildren(pending);writePref(storeStorage(),store.value)
      const url=new URL(location.href)
      url.searchParams.set('store',store.value)
      history.replaceState(null,'',url)
      const query='?store='+encodeURIComponent(store.value)
      $('agency-line-link').href='/agency-line/'+query
      $('agency-studio').href='/studio/'+query
      $('agency-calendar').href='/interview/staff.html'+query
      $('agency-calendar-request').href='/calendar-setup/'+query
      $('agency-inbox').href='/workflows/'+query+'&use=recruitment'
      $('agency-form-editor').href='/workflows/'+query+'&use=recruitment&tab=forms'
      $('agency-tag-manager').href='/workflows/'+query+'&use=recruitment&tab=tags'
      $('agency-recruitment').href='/workflows/'+query+'&use=recruitment&tab=recruitment'
      $('agency-form-responses').href='/workflows/'+query+'&use=recruitment&tab=responses'
      $('agency-sources').href='/workflows/'+query+'&use=recruitment&tab=sources'
      $('agency-menus').href='/workflows/'+query+'&use=recruitment&tab=rich-menus'
      $('agency-checks').href='/workflows/'+query+'&use=recruitment&tab=checks'
      if(canManageStores){
        const selected=store.value
        mountBudget($('agency-budget'),selected,masterCall,(revision,next)=>{
          if(storeSetup?.id===selected&&storeSetup.revision===revision)storeSetup.revision=next
        })
        loadStoreSetup(selected)
      }
    }
    store.onchange=renderLinks
    renderLinks()
    $('agency-steps').hidden=!['admin','manager'].includes(session.actor.role)
    $('agency-line').hidden=!session.actor.agency||session.actor.role!=='admin'
    $('agency-tags').hidden=!['admin','manager'].includes(session.actor.role)
    $('agency-acquisition').hidden=!['admin','manager'].includes(session.actor.role)
    $('agency-forms').hidden=!['admin','manager'].includes(session.actor.role)
    $('agency-interview').hidden=!['admin','manager','recruiter'].includes(session.actor.role)
    $('agency-stores').hidden=false
    $('agency-tools').hidden=false
    if($('agency-steps').hidden&&$('agency-interview').hidden)status.textContent='操作権限が付与された機能はありません。'
  }else{status.textContent=canManageStores?'最初に「＋ 新しい店舗を登録」を押してください。':'操作できる店舗がありません。';$('agency-stores').querySelector('label').hidden=true;$('agency-store-hint').hidden=true;if(canManageStores){$('agency-create-details').hidden=false;$('agency-create-details').open=true;$('agency-beginner').hidden=true}}
}catch(error){status.textContent=error.message}

let createAttempt=null
$('agency-store-create').onsubmit=async event=>{
  event.preventDefault()
  const form=event.currentTarget,button=form.querySelector('button[type="submit"]')
  button.disabled=true;$('agency-create-status').textContent='店舗を登録しています…'
  try{
    const data=Object.fromEntries(new FormData(form)),fingerprint=JSON.stringify(data)
    if(createAttempt?.fingerprint!==fingerprint)createAttempt={fingerprint,key:crypto.randomUUID()}
    const result=await masterCall('/stores','POST',data,createAttempt.key)
    createAttempt=null
    location.assign('/master/?store='+encodeURIComponent(result.id))
  }catch(error){$('agency-create-status').textContent=error.message;button.disabled=false}
}
$('agency-feature-defaults').onclick=()=>{
  for(const input of $('agency-feature-options').querySelectorAll('input[type="checkbox"]'))
    input.checked=!['interviewers_enabled','google_write_enabled','waitlist_enabled'].includes(input.name)
}
$('agency-store-eligibility').onsubmit=event=>{
  event.preventDefault();const form=event.currentTarget,data=new FormData(form)
  saveSetup('eligibility',{verified:data.has('verified'),reference:data.get('reference').trim()||(data.has('verified')?'許可・届出とLINE利用条件を確認':'利用条件の確認解除')})
}
$('agency-store-features').onsubmit=event=>{
  event.preventDefault();const form=event.currentTarget,data=new FormData(form)
  saveSetup('features',Object.fromEntries(Object.keys(recruitmentFeatureLabels).map(key=>[key,data.has(key)])))
}
$('agency-store-automation').onsubmit=event=>{
  event.preventDefault();const form=event.currentTarget,data=new FormData(form)
  if(!storeSetup)return
  const enabled=form.elements.enabled.checked,contract=data.has('contract')
  const changed=enabled!==storeSetup.auto_enabled
  if(changed&&!confirm(enabled?'この店舗の自動配信を開始しますか？':'この店舗の自動配信を停止します。進行中の配信は終了します。よろしいですか？'))return
  const reason=changed?(enabled?'自動配信の運用開始':data.get('stop_reason')):(contract?'契約・運用許可を確認':'契約確認の解除')
  saveSetup('automation',{contract,enabled,reason:[reason,data.get('reason').trim()].filter(Boolean).join(' ／ ')})
}

// マスター管理は登録された2名と監督者だけが利用できる。
const masterSection=$('agency-master')
const masterStatus=$('agency-master-status')
let masterInfo=null
let lastMasterInvite=null,lastPairInvite=null
async function masterCall(path,method='GET',data,key){
  const response=await jsonFetch('/api/v1'+path,{
    method,
    headers:{'Content-Type':'application/json',...(method==='POST'?{'Idempotency-Key':key??crypto.randomUUID()}:{})},
    body:data===undefined?undefined:JSON.stringify(data),
  })
  const result=await response.json().catch(()=>({}))
  if(!response.ok)throw apiError(response,result,'操作できませんでした。')
  return result
}
function renderMaster(){
  $('agency-master-content').replaceChildren(masterTeam(masterInfo,{
    inviteResult:lastMasterInvite,refresh:loadMaster,pairResult:lastPairInvite,
    pairInvite:async data=>{lastPairInvite=await masterCall('/agency-master/pair/invite','POST',data);await loadMaster();masterStatus.textContent='専用リンクをそれぞれ本人だけに渡してください。'},
    pairExtend:async data=>{const result=await masterCall('/agency-master/pair/extend','POST',data);lastPairInvite={...result,candidates:[...(lastPairInvite?.id===result.id?lastPairInvite.candidates:[]),...result.candidates]};await loadMaster();masterStatus.textContent='3人目の専用リンクを本人だけに渡してください。'},
    pairApproveCandidate:async data=>{await masterCall('/agency-master/pair/approve-candidate','POST',data);await loadMaster();masterStatus.textContent='担当者を有効化しました。現在のパスワードでログインできます。'},
    pairConfirm:async id=>{await masterCall('/agency-master/pair/confirm','POST',{id});lastPairInvite=null;location.reload()},
    pairCancel:async id=>{await masterCall('/agency-master/pair/cancel','POST',{id});lastPairInvite=null;await loadMaster();masterStatus.textContent='2名の招待を取り消しました。'},
    invite:async data=>{
      lastMasterInvite=await masterCall('/agency-master/invite','POST',data)
      await loadMaster()
      masterStatus.textContent=lastMasterInvite.existing_active?'既存のアカウントを候補者に登録しました。最終確定してください。':'招待を発行しました。本人が有効化した後、追加・交代を確定してください。'
    },
    approve:async (pending,replaces)=>{
      await masterCall('/agency-master/promote','POST',{pending,mode:replaces?'replace':'add',...(replaces?{replace_id:replaces}:{})})
      lastMasterInvite=null
      if(await loadMaster())masterStatus.textContent=replaces?'引き継ぎが完了しました。':'兼任マスターを追加しました。2名とも利用できます。'
      else{masterStatus.textContent='引き継ぎが完了しました。新しいマスターでログインしてください。';location.reload()}
    },
    remove:async target=>{
      await masterCall('/agency-master/remove','POST',{target})
      lastMasterInvite=null
      if(await loadMaster())masterStatus.textContent='対象のマスターの権限を終了しました。'
      else location.reload()
    },
  }))
}
async function loadMaster(){
  try{
    masterInfo=await masterCall('/agency-master')
    masterSection.hidden=false
    renderMaster()
    return true
  }catch{masterSection.hidden=true;return false}
}
loadMaster()
