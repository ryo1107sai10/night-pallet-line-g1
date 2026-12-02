import {jsonFetch,apiError} from './api-client.mjs'
import {mountPiyomaru} from './piyomaru.mjs'
import {tourDestination,isTourPage,restoreTour,saveTour} from './tour-navigation.mjs'

function node(tag,text,className){
  const item=document.createElement(tag)
  if(text)item.textContent=text
  if(className)item.className=className
  return item
}
function button(text,action){
  const item=node('button',text,'npl-tour-button')
  item.type='button';item.onclick=action;return item
}
export async function tourRequest(id,content){
  const response=await jsonFetch('/api/v1/platform/tours'+(id?'/'+encodeURIComponent(id):''),content?{
    method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(content),
  }:{})
  const result=await response.json()
  if(!response.ok)throw apiError(response,result,'画面ツアーを読み込めませんでした。')
  return result
}

export function mountTour(page){
  mountPiyomaru(page)
  if(document.querySelector('#npl-tour'))return
  const css=node('link');css.rel='stylesheet';css.href='/static/tour.css';document.head.append(css)
  const launcher=button('画面ツアー',()=>toggle())
  launcher.id='npl-tour';launcher.setAttribute('aria-controls','npl-tour-panel');launcher.setAttribute('aria-expanded','false')
  const panel=node('aside',null,'npl-tour-panel');panel.id='npl-tour-panel';panel.setAttribute('aria-label','画面ツアー');panel.hidden=true
  document.body.append(launcher,panel)
  let state=restoreTour(),marked=null,observer,tours,highlightStatus
  const currentStep=()=>state&&tours?.[state.id]?.steps?.[state.step]
  function clearTarget(){
    observer?.disconnect();observer=null
    marked?.classList.remove('npl-tour-target');marked=null
  }
  function highlight(selector){
    clearTarget()
    const find=()=>{
      if(!state||!currentStep())return
      if(!isTourPage(currentStep().page,page,state)){
        marked?.classList.remove('npl-tour-target');marked=null
        if(highlightStatus&&highlightStatus.textContent!=='案内先の店舗・画面が変更されました。「案内対象の画面を開く」で戻れます。')highlightStatus.textContent='案内先の店舗・画面が変更されました。「案内対象の画面を開く」で戻れます。'
        return
      }
      const item=selector.split(',').map(s=>Array.from(document.querySelectorAll(s.trim())).find(el=>el.getClientRects().length&&getComputedStyle(el).visibility!=='hidden')).find(Boolean)
      if(item===marked)return
      marked?.classList.remove('npl-tour-target');marked=item??null
      if(!marked){if(highlightStatus)highlightStatus.textContent='対象箇所が未表示です。機能設定や画面のタブを確認してください。';return}
      if(highlightStatus)highlightStatus.textContent='紫色の枠が操作する場所だよ。'
      marked.classList.add('npl-tour-target');marked.scrollIntoView({block:'start',inline:'nearest'})
    }
    observer=new MutationObserver(find)
    observer.observe(document.body,{childList:true,subtree:true,attributeFilter:['hidden','open','data-part','data-guide-section','aria-current']})
    find()
    if(!marked&&highlightStatus)highlightStatus.textContent='対象箇所が未表示です。機能設定や画面のタブを確認してください。'
  }
  async function show(focus=true){
    launcher.disabled=true
    try{
      tours=await tourRequest()
      if(state&&(!Object.hasOwn(tours,state.id)||!currentStep())){state=null;saveTour(null)}
      draw(focus)
    }catch(error){
      panel.replaceChildren(node('p',error.message),button('閉じる',hide));panel.hidden=false
      launcher.setAttribute('aria-expanded','true');panel.querySelector('button').focus()
    }finally{launcher.disabled=false}
  }
  function toggle(){if(!panel.hidden)hide();else {if(state?.paused){state={...state,paused:false};saveTour(state)}void show()}}
  function hide(focus=true){
    clearTarget();panel.hidden=true;launcher.setAttribute('aria-expanded','false');if(focus){if(state){state={...state,paused:true};saveTour(state)}launcher.focus()}
  }
  function finish(){saveTour(null);state=null;hide()}
  function go(){
    const next=currentStep()?.page
    if(next)location.assign(tourDestination(next,state.tenant,state.store))
  }
  function move(step){
    if(!state)return
    state={...state,step};saveTour(state)
    if(!isTourPage(currentStep().page,page,state))go()
    else draw(true)
  }
  function guidePicker(id){
    hide(false)
    window.dispatchEvent(new CustomEvent('npl:piyomaru-guide',{detail:{id}}))
  }
  function draw(focus=false){
    clearTarget();panel.hidden=false;launcher.setAttribute('aria-expanded','true')
    const heading=node('h2',state?tours[state.id].title:'何をしますか？');heading.tabIndex=-1
    const title=node('div',null,'npl-tour-title');title.append(heading,button('閉じる',hide));const guide=node('div',null,'npl-tour-piyomaru');const mascot=node('span',null,'piyo-sprite');mascot.dataset.expression='working';mascot.setAttribute('aria-hidden','true');guide.append(mascot,node('strong','ピヨ丸の画面案内'));panel.replaceChildren(guide,title)
    if(!state){
      const choices=node('div',null,'npl-tour-choices')
      for(const [id,tour] of Object.entries(tours))choices.append(button(tour.title,()=>guidePicker(id)))
      const editor=node('a','画面ツアーを編集','npl-tour-editor-link');editor.href='/platform/tours/'
      panel.append(choices,editor)
    }else{
      const {page:next,target,caption,body}=currentStep(),matches=isTourPage(next,page,state)
      panel.append(node('p',(state.step+1)+' / '+tours[state.id].steps.length,'npl-tour-count'),node('h3',caption),node('p',body))
      highlightStatus=node('p',matches?'操作箇所を確認しています…':'案内対象の店舗・画面を開いてから進めよう。','npl-tour-help')
      highlightStatus.setAttribute('role','status');panel.append(highlightStatus)
      const actions=node('div',null,'npl-tour-actions')
      actions.append(button('案内を終了',finish),button('案内対象の画面を開く',go))
      if(matches){
        if(state.step>0)actions.append(button('前へ',()=>move(state.step-1)))
        actions.append(button('対象箇所を表示',()=>highlight(target)))
        actions.append(tours[state.id].steps.length===state.step+1?button('完了',finish):button('次へ',()=>move(state.step+1)))
      }
      panel.append(actions);if(matches)highlight(target)
    }
    if(focus)heading.focus({preventScroll:true})
  }
  panel.addEventListener('keydown',e=>{if(e.key==='Escape')hide()})
  window.addEventListener('npl:tour-start',()=>{state=restoreTour();void show(true)})
  window.addEventListener('npl:piyomaru-open',()=>{if(!panel.hidden)hide(false)})
  document.addEventListener('change',e=>{
    if(!panel.hidden&&state&&e.target.matches?.('#workspace-store,#stores,#store,#use'))draw(false)
  })
  window.addEventListener('popstate',()=>{if(!panel.hidden&&state)draw(false)})
  // A paused tour comes back only via its launcher unless a new guide started
  // a navigation here; never highlight a different tenant/store by accident.
  if(state&&!state.paused)void show(false)
}
