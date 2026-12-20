import {lineDiagnostics} from './line-diagnostics.mjs'
import {jsonFetch,apiError} from './api-client.mjs'
import {lineSetupLinks,lineConsoleId,optionalProviderId} from './line-setup.mjs'

const $=id=>document.getElementById(id)
const status=$('line-status'), store=$('line-store'), registration=$('line-register')
const detail=$('line-detail'), selection=$('connection-select')
let channelId, channels=[], busy=false
const element=(tag,text,cls)=>{
  const item=document.createElement(tag)
  if(text!==undefined)item.textContent=text
  if(cls)item.className=cls
  return item
}
const action=(label,run)=>{
  const button=element('button',label,'secondary')
  button.type='button';button.onclick=()=>perform(run);return button
}
const link=(title,href)=>{
  const a=element('a',title,'studio-link');a.href=href;a.target='_blank';a.rel='noopener noreferrer';return a
}
async function request(path,method='GET',data){
  const response=await jsonFetch('/api/v1'+path,{method,headers:{'Content-Type':'application/json',...(method==='POST'?{'Idempotency-Key':crypto.randomUUID()}:{})},
    body:data===undefined?undefined:JSON.stringify(data)})
  if(response.status===401){location.replace('/master/');throw new Error('再ログインしてください。')}
  const result=await response.json().catch(()=>({}))
  if(!response.ok)throw apiError(response,result,'操作できませんでした。')
  return result
}
function base(){return '/stores/'+encodeURIComponent(store.value)+'/connections'}
function setBusy(value){
  busy=value;store.disabled=value;registration.querySelector('button').disabled=value
  for(const button of detail.querySelectorAll('button'))if(!button.closest('.line-diagnosis'))button.disabled=value||button.dataset.waiting==='true'
  const selector=selection.querySelector('select');if(selector)selector.disabled=value
}
async function perform(run){
  if(busy)return
  setBusy(true);status.textContent='処理中…'
  try{await run()}catch(error){status.textContent=error.message}
  finally{setBusy(false)}
}
function updateLinks(){
  const links=lineSetupLinks({basic_id:$('basic-id').value,provider_id:registration.elements.provider_id.value,messaging_id:registration.elements.messaging_id.value})
  $('manager-link').href=links.managerMessaging;$('developer-link').href=links.provider
  $('basic-link').href=links.messagingBasics;$('token-link').href=links.messagingSettings
  const add=$('friend-add-link')
  add.hidden=!links.friendAdd
  if(links.friendAdd)add.href=links.friendAdd
  else add.removeAttribute('href')
}
registration.addEventListener('input',updateLinks)
registration.onsubmit=event=>{
  event.preventDefault()
  perform(async()=>{
    const data=Object.fromEntries(new FormData(registration));data.purpose='recruitment'
    const provider=optionalProviderId(data.provider_id)
    if(provider)data.provider_id=provider
    else delete data.provider_id
    data.messaging_id=lineConsoleId(data.messaging_id,'channel')
    if(!data.messaging_id)throw new Error('チャネルIDまたはLINE Developersのチャネル設定画面のURLを入力してください。')
    for(const name of ['existing_tools','existing_webhook'])if(!data[name])delete data[name]
    data.management_authority=data.management_authority.trim()||'設定確認時に管理権限を記録'
    const created=await request(base(),'POST',data)
    channelId=created.id;registration.reset();$('basic-id').value='';updateLinks()
    await loadConnections();status.textContent='登録しました。店舗専用Webhook URLの設定へ進んでください。'
    $('line-connections').scrollIntoView({behavior:'smooth',block:'start'})
  })
}
async function renderConnection(){
  detail.replaceChildren()
  const current=channels.find(item=>item.id===channelId)
  if(!current){detail.append(element('p','この店舗に採用用の手動LINE接続はまだありません。上のフォームで登録してください。'));return}
  const prefix=base()+'/'+current.id, links=lineSetupLinks(current)
  const connectionState=element('p',current.status==='connected'?'接続済み':'接続確認中')
  detail.append(element('h3',current.label+'　'+(current.basic_id??'')),connectionState,
    element('p','Webhook URLをLINE DevelopersのMessaging API設定に貼り付け、検証・Webhook利用・再送を有効にします。'))
  const url=element('input');url.readOnly=true;url.value=current.webhook_url;url.setAttribute('aria-label','店舗専用Webhook URL')
  const linksRow=element('div',undefined,'actions')
  linksRow.append(link('Webhook設定を開く',links.messagingSettings),link('LINEの応答設定',links.responseHelp),action('Webhook URLをコピー',async()=>{
    await navigator.clipboard.writeText(current.webhook_url);status.textContent='Webhook URLをコピーしました。'
  }))
  if(links.friendAdd)linksRow.append(link('友だち追加リンクを開く',links.friendAdd))
  detail.append(url,linksRow)
  const providerSettings=element('details')
  providerSettings.id='line-provider-settings'
  providerSettings.append(element('summary','プロバイダーID（任意・後から設定）'),
    element('p',current.provider_id?'登録済み：'+current.provider_id:'未登録でも接続・配信できます。分かった時に追加してください。','muted'))
  const providerLabel=element('label','プロバイダーID（任意）'),providerInput=element('input')
  providerInput.name='provider_id';providerInput.value=current.provider_id??'';providerInput.maxLength=500
  providerInput.placeholder='分からなければ空欄でOK'
  providerLabel.append(providerInput)
  const providerForm=element('form')
  const saveProvider=element('button','プロバイダーIDを保存');saveProvider.type='submit'
  providerForm.append(providerLabel,saveProvider)
  providerForm.onsubmit=e=>{e.preventDefault();perform(async()=>{
    await request(prefix+'/provider','PATCH',{revision:current.revision,previous_provider_id:current.provider_id??null,provider_id:optionalProviderId(providerInput.value)})
    await loadConnections();status.textContent='プロバイダーIDを保存しました。LINEの接続・配信状態は変わりません。'
  })}
  providerSettings.append(providerForm);detail.append(providerSettings)
  const diagnosis=lineDiagnostics({channel:current,prefix,call:request,refresh:loadConnections,
    notify:message=>{status.textContent=message},agency:true})
  diagnosis.addEventListener('line-probe-complete',()=>{connectionState.textContent='接続済み'})
  detail.append(diagnosis)
}
async function loadConnections(){
  const path=base(),connections=await request(path)
  if(path!==base())return
  channels=connections.filter(item=>item.purpose==='recruitment'&&!item.module_channel_id)
  if(!channels.some(item=>item.id===channelId))channelId=channels[0]?.id
  selection.replaceChildren();if(channels.length){
    const label=element('label','公式LINE'), select=element('select');for(const item of channels)select.append(new Option(item.label+(item.basic_id?' '+item.basic_id:''),item.id))
    select.value=channelId;select.onchange=()=>perform(async()=>{channelId=select.value;await renderConnection();status.textContent='公式LINEを切り替えました。'})
    label.append(select);selection.append(label)
  }
  await renderConnection()
}
function storeChanged(wantedChannel){
  channelId=wantedChannel;registration.reset();$('basic-id').value='';updateLinks()
  const url=new URL(location.href);url.searchParams.set('store',store.value);url.searchParams.delete('line_channel');history.replaceState(null,'',url)
  $('agency-return').href='/master/?store='+encodeURIComponent(store.value)
  return loadConnections()
}
try{
  const session=await request('/session')
  if(!session.actor.agency||session.actor.role!=='admin'){location.replace('/staff/');throw new Error('代理店マスター専用画面です。')}
  $('line-account').textContent=session.actor.email
  store.replaceChildren(...session.stores.map(item=>new Option(item.name,item.id)))
  if(!session.stores.length)throw new Error('管理する店舗がありません。')
  const wanted=new URLSearchParams(location.search).get('store');if(session.stores.some(item=>item.id===wanted))store.value=wanted
  store.onchange=()=>perform(async()=>{await storeChanged();status.textContent='店舗を切り替えました。'})
  $('line-workspace').hidden=false;await perform(async()=>{await storeChanged(new URLSearchParams(location.search).get('line_channel'));status.textContent='';if(['#line-connections','#line-console-checks','#line-tester'].includes(location.hash))$(location.hash.slice(1))?.scrollIntoView({block:'start'})})
}catch(error){status.textContent=error.message}
