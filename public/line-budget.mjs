// Shared by the agency home (both modes) and the store automation page.
const node=(tag,text,cls)=>{
  const n=document.createElement(tag)
  if(text!=null)n.textContent=text
  if(cls)n.className=cls
  return n
}
const count=value=>value==null?'—':value.toLocaleString('ja-JP')+'通'
const stamp=value=>new Intl.DateTimeFormat('ja-JP',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',timeZone:'Asia/Tokyo'}).format(new Date(value))
function lineRow(c){
  const card=node('div',null,'lb-account')
  const top=node('div',null,'lb-row')
  top.append(node('strong',c.label+(c.basic_id?'  '+c.basic_id:'')))
  if(c.warning){
    const warning=node('span',c.warning===100?'上限に到達':'上限の'+c.warning+'％に到達','lb-badge')
    card.dataset.level=c.warning>=90?'high':'warn'
    top.append(warning)
  }
  card.append(top)
  if(!c.available){
    card.append(node('p','LINEの通数を取得できません。接続状態を確認して「残数を更新」を押してください。','lb-alert'))
    return card
  }
  const line=c.line_limit===null?'LINEの上限は未設定です。使用 '+count(c.line_used):
    'LINEの使用 '+count(c.line_used)+' ／ '+count(c.line_limit)+'　残り '+count(c.line_remaining)
  card.append(node('p',line,'lb-note'))
  if(c.remaining===null){
    card.append(node('p','LINEから上限を取得できないため、手動で店舗上限を設定してください。','lb-alert'))
    return card
  }
  const bar=node('progress')
  bar.max=100;bar.value=c.percent
  bar.setAttribute('aria-label','LINEと店舗のうち高い方の使用率')
  const metric=node('div',null,'lb-meter')
  metric.append(bar,node('strong',c.percent+'%'))
  const values=node('div',null,'lb-values')
  values.append(node('span','通常配信　残り '+count(c.ordinary)),node('span','面接通知専用 '+count(Math.min(c.reserve,c.remaining))))
  card.append(metric,values)
  if(c.ordinary===0)card.append(node('p',c.remaining?'通常配信は上限です。残りは面接の確定操作・確定通知・リマインド専用です。':'今月の送信枠を使い切りました。','lb-alert'))
  else if(c.warning)card.append(node('p',c.warning>=90?'配信前に宛先数と残数を確認してください。':'今月の配信予定と残数を確認してください。','lb-alert'))
  return card
}
export function budgetWarning(state,limit,pct){
  const reasons=[]
  if(limit!==null&&limit<=state.store_used)reasons.push('今月の面接通知も止まります。')
  else if(pct===100||state.channels.some(c=>{
    if(!c.available||c.line_limit===null&&limit===null)return true
    const cap=Math.min(limit??Infinity,c.line_limit??Infinity)
    const free=Math.min(limit===null?Infinity:limit-state.store_used,c.line_remaining??Infinity)
    return Math.min(free,c.remaining??Infinity)<=Math.floor(cap*pct/100)
  }))reasons.push('通常配信が止まる可能性があります。')
  if(state.monthly_limit!==null&&(limit===null||limit>state.monthly_limit)||pct<state.notification_reserve_percent)
    reasons.push('配信可能数が増え、追加料金が発生する場合があります。')
  return reasons.join('')
}
let reserveFieldId=0
function reserveField(fields,control){
  const field=node('div',null,'lb-reserve-field'),row=node('div',null,'lb-reserve-title')
  const label=node('label','面接通知用に確保（％）')
  control.id='lb-reserve-'+(++reserveFieldId)
  label.htmlFor=control.id
  const help=node('button',null,'lb-help')
  help.type='button'
  help.setAttribute('aria-label','面接通知の対象と対象外を見る')
  help.setAttribute('aria-haspopup','dialog')
  help.append(node('span','？'))
  row.append(label,help)
  field.append(row,control)
  fields.append(field)

  const dialog=node('dialog',null,'lb-help-dialog')
  const head=node('div',null,'lb-help-head'),title=node('h2','面接通知の対象と対象外')
  title.id=control.id+'-title'
  dialog.setAttribute('aria-labelledby',title.id)
  const close=node('button','閉じる','secondary')
  close.type='button'
  head.append(title,close)
  const body=node('div',null,'lb-help-body')
  body.tabIndex=0
  const group=(heading,items,cls)=>{
    const section=node('section',null,cls),list=node('ul')
    for(const item of items)list.append(node('li',item))
    section.append(node('h3',heading),list)
    return section
  }
  const example=node('div',null,'lb-help-example')
  example.append(node('strong','例　月200通のうち10％を確保'),
    node('p','残り20通になると、下の「対象」の通知だけが送れます。200通を使い切ると面接通知も止まります。'))
  body.append(example,
    group('対象　確保した枠で送れる通知',[
      '予約・日程変更・キャンセルの本人確認',
      '面接予約の確定通知',
      '面接前日のリマインド（原則18時）',
      '面接3時間前のリマインド（設定時）',
      '日程変更・キャンセルなどの操作結果',
    ],'lb-help-included'),
    group('対象外　通常の送信枠を使うもの',[
      '友だち追加の挨拶、名前・最寄駅・年齢の質問',
      '応募のお礼、予約URLの案内、キャンセル待ちの空き通知',
      '未予約者への再案内、ステップ配信、一斉配信',
    ],'lb-help-ordinary'),
    node('p','送信に使う機能で判定します。「面接」と書いたステップ配信も対象外です。枠を確保するだけで通知がオンになることはありません。','lb-note'))
  dialog.append(head,body)
  help.onclick=()=>{dialog.showModal();body.scrollTop=0}
  close.onclick=()=>dialog.close()
  dialog.onclick=e=>{if(e.target===dialog)dialog.close()}
  dialog.onclose=()=>help.focus({preventScroll:true})
  return dialog
}
function editor(state,save){
  const details=node('details'),summary=node('summary','送信上限を設定')
  const form=node('form'),fields=node('div',null,'lb-fields')
  const label=(name,control)=>{
    const box=node('label',name)
    box.append(control);fields.append(box)
    return box
  }
  const number=(min,max,value)=>{
    const el=node('input')
    el.type='number';el.step='1';el.min=String(min);el.max=String(max)
    el.value=value??'';el.inputMode='numeric';el.required=true
    return el
  }
  const mode=node('select')
  mode.append(new Option('LINEの上限に合わせる','auto'),new Option('店舗の上限を手動で設定','manual'))
  mode.value=state.monthly_limit===null?'auto':'manual'
  label('上限の設定方法',mode)
  const cap=number(1,1000000,state.monthly_limit),capLabel=label('店舗全体の月間上限（通）',cap)
  const reserve=number(0,100,state.notification_reserve_percent)
  const reserveHelp=reserveField(fields,reserve)
  const reason=node('input')
  reason.maxLength=200;reason.placeholder='例　面接の確定通知を優先するため'
  label('変更理由（任意）',reason)
  const note=node('p',null,'lb-note'),status=node('p',null,'lb-alert')
  status.setAttribute('role','status')
  const changed=()=>mode.value!==(state.monthly_limit===null?'auto':'manual')||
    cap.value!==String(state.monthly_limit??'')||reserve.value!==String(state.notification_reserve_percent)||!!reason.value.trim()
  form.addEventListener('input',()=>{details.dataset.edited=String(changed())})
  const preview=()=>{
    const auto=mode.value==='auto'
    capLabel.hidden=cap.disabled=auto
    const desc=auto?'店舗独自の上限を外し、公式LINEごとの上限を使います。':'店舗上限は全ての公式LINEで共有し、LINE側の上限も守ります。'
    note.textContent=desc+' 確保分は面接の確定操作・確定通知・リマインドに使えます。0％で解除、100％で通常配信を停止します。'+
      (auto?' LINEの有料追加分を含む場合があります。':'')+
      (auto&&state.channels.some(c=>c.available&&c.line_limit===null)?' 上限が未設定のLINEは送れません。手動設定をご利用ください。':'')
  }
  mode.onchange=()=>{
    if(mode.value==='auto'&&reserve.value==='0')reserve.value='10'
    preview();details.dataset.edited=String(changed())
  }
  preview()
  const submit=node('button','送信枠を保存','primary')
  submit.type='submit'
  form.append(fields,note,status,submit)
  form.onsubmit=async e=>{
    e.preventDefault()
    if(submit.disabled||!form.isConnected)return
    const limit=mode.value==='manual'?Number(cap.value):null
    const pct=Number(reserve.value)
    if(limit===state.monthly_limit&&pct===state.notification_reserve_percent){status.textContent='設定は変更されていません。';return}
    const risk=budgetWarning(state,limit,pct)
    if(risk&&!confirm((limit===null?'LINEの上限に合わせる':'月間上限 '+count(limit))+' ／ 面接通知用 '+pct+'％\n'+risk+'この店舗の送信枠を変更しますか？'))return
    submit.disabled=true;status.textContent='保存中…'
    try{await save({revision:state.revision,monthly_limit:limit,notification_reserve_percent:pct,reason:reason.value.trim()||'管理画面から送信枠を変更'})}
    catch(error){status.textContent=error.message+' 入力を控えて残数を更新し、設定を確認してください。'}
    finally{submit.disabled=false}
  }
  details.append(summary,form,reserveHelp)
  return details
}

let timer
export function mountBudget(root,id,call,onSaved){
  clearInterval(timer)
  root.hidden=false
  const box=node('div',null,'line-budget')
  const head=node('div',null,'lb-row')
  const refresh=node('button','残数を更新','secondary')
  refresh.type='button'
  const body=node('div'),status=node('span','LINEの送信枠を確認中…','lb-note')
  status.setAttribute('role','status')
  head.append(node('h2','今月のLINE送信枠'),refresh)
  box.append(head,status,body);root.replaceChildren(box)
  const path='/stores/'+encodeURIComponent(id)+'/line-budget'
  let busy=false
  async function load(saved=false){
    if(busy)return
    busy=refresh.disabled=true
    status.textContent=(saved?'送信枠を保存しました。':'')+'残数を確認中…'
    try{
      const data=await call(path)
      if(!box.isConnected||data.store_id!==id)return
      const local=data.monthly_limit===null?'LINE連動':'店舗上限 '+count(data.monthly_limit)
      status.textContent=(saved?'送信枠を保存しました。':'')+local+' ／ 店舗の使用 '+count(data.store_used)+' ／ 面接通知用 '+data.notification_reserve_percent+'％　'+stamp(data.checked_at)+' 更新'
      const rows=node('div',null,'lb-accounts')
      for(const account of data.channels)rows.append(lineRow(account))
      if(!data.channels.length)rows.append(node('p','公式LINEを連携すると今月の残数を確認できます。','lb-note'))
      const info=node('p','残数は目安です。LINE側の他の配信や処理中の送信も考慮します。使用率はLINEと店舗のうち高い方です。','lb-note')
      body.replaceChildren(rows)
      if(data.channels.length)body.append(info)
      if(data.editable)body.append(editor(data,async payload=>{
        busy=refresh.disabled=true
        let result
        try{result=await call(path,'PATCH',payload)}
        finally{busy=refresh.disabled=false}
        if(!box.isConnected)return
        onSaved(data.revision,result.revision)
        body.replaceChildren()
        await load(true)
      }))
      else body.append(node('p','複数の用途で共有する店舗上限は、全体の管理者にご相談ください。','lb-note'))
    }catch{
      status.textContent=(saved?'送信枠を保存しました。':'')+'取得できません。残数を更新してください。'
      body.replaceChildren()
    }finally{busy=refresh.disabled=false}
  }
  refresh.onclick=()=>{
    if(body.querySelector('details[data-edited=true]')&&!confirm('編集中の送信枠を破棄して更新しますか？'))return
    void load()
  }
  void load()
  timer=setInterval(()=>{
    if(!box.isConnected){clearInterval(timer);return}
    if(!document.hidden&&!body.querySelector('details[open],details[data-edited=true]'))void load()
  },300000)
}
