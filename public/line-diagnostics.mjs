import {lineAttestations,lineSetupLinks,recordAndVerify} from './line-setup.mjs'

// Display only local explanations. The assistant and history never receive a
// credential, an invitation code, a webhook payload or the LINE response body.
const guides={
  token_rejected:['トークンを確認できません','LINE Developersで同じチャネルの「チャネルアクセストークン（長期）」と登録内容を照合してください。無効・失効の可能性があります。'],
  wrong_channel:['トークンの発行元が違います','対象店舗のMessaging APIチャネルを開き、基本設定のチャネルIDとトークンの発行元をそろえてください。'],
  bot_unavailable:['公式LINEの情報を取得できません','チャネルの種類と管理権限を確認し、トークンを再診断してください。'],
  wrong_bot:['登録した公式LINEと一致しません','店舗と公式LINEの組み合わせを確認してください。既存店舗のトークンはむやみに再発行しないでください。'],
  webhook_url:['Webhook URLが一致しません','この店舗専用のURLをコピーし、Messaging API設定の「Webhook URL」に貼り付けて保存してください。'],
  webhook_off:['Webhookがオフです','Messaging API設定で「Webhookの利用」をオンにしてから再診断してください。'],
  webhook_read:['Webhook設定を取得できません','チャネルの権限とトークンを確認してから、Webhookを再診断してください。'],
  webhook_test:['Webhookの疎通に失敗しました','LINE Developersで「検証」を押し、対象チャネルのシークレットと登録先を確認してください。通信障害の可能性もあります。'],
  token_first:['トークンの照合が必要です','先にトークンを確認し、成功後にWebhookを再診断してください。'],
  busy:['LINE側で一時的に回数を制限中です','設定を変更せず、少し時間をおいて再診断してください。'],
  unavailable:['通信結果を確認できません','障害や通信遅延の可能性があります。設定を変更せず、時間をおいて再診断してください。'],
  failed:['テスト送信に失敗しました','トークンの有効性、友だち追加、ブロックの有無、LINEの送信上限を確認してください。原因はまだ確定できません。'],
  cancelled:['テスト送信が取り消されました','配信停止や接続の変更がないか管理者に確認してください。自動再送は行いません。'],
  unknown:['テスト送信の結果が不明です','重複を避けるため再送せず、端末のトークと履歴を確認してください。'],
  expired:['コードの有効期限が切れました','新しいコードを発行し、そのコードで最初から2通送信してください。'],
  verify:['本人確認待ちです','管理・開発権限のない一般LINEから「接続テスト 」とコードをまとめて1通で送ってください。'],
  receive:['2通目を待っています','同じトークから「動作確認」とだけ送ってください。届かない場合はWebhookの利用とURLを確認してください。'],
  ready:['2通とも確認できました','対象のテスト利用者を確認し、「接続テストを1通送る」を押してください。'],
  sending:['LINEの受付結果を確認中です','再送せずにお待ちください。進捗は自動で更新します。'],
  accepted:['LINEがテスト送信を受け付けました','一般LINEのトークで「Night PRO LINEの接続テストです。」の到着を確認してから、最後の受信項目にチェックして保存してください。'],
  complete:['端末への到着を記録済みです','この接続の実機確認は完了です。一般向け自動配信の開始は別の設定です。'],
  settings:['まず設定を確認します','上から3項目を確認し、保存ボタンを押してください。トークンとWebhookを順に照合します。'],
  test:['実機の接続テストに進めます','一般LINEを用意して「テストコードを発行」を押します。発行しただけではメッセージは送られません。']
}
export const lineGuide=key=>Object.hasOwn(guides,key)?guides[key]:guides.unavailable
const kinds={token:'トークン',webhook:'Webhook',send:'テスト送信'}
const states={queued:'送信待ち',submitting:'送信中',accepted:'LINE受付済み',failed:'送信失敗',unknown:'結果不明',cancelled:'取り消し'}
const labels={customer:'顧客',recruitment:'採用'}
const date=value=>new Date(value).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})
const node=(tag,text,cls)=>{
  const el=document.createElement(tag)
  if(text!=null)el.textContent=text
  if(cls)el.className=cls
  return el
}
const active=t=>Date.parse(t.expires_at)>Date.now()
const working=t=>['queued','submitting'].includes(t.send_status)
const pending=t=>working(t)||(!t.send_status&&active(t))
export function testerStage(t){
  if(working(t))return 'sending'
  if(t.send_status)return t.send_status
  if(!active(t))return 'expired'
  return !t.verified_at?'verify':!t.received?'receive':'ready'
}

const diagnosisItems=[
  ['token_verified','トークン','token','登録した公式LINEとトークンの発行元が一致すると確認済みになります。'],
  ['webhook_verified','Webhook','webhook','専用URLが一致し、Webhookがオンで、LINEからの疎通テストに成功すると確認済みになります。'],
  ['tester_verified','本人確認',null,'発行したコードと一般LINEから届いた1通目が一致すると確認済みになります。'],
  ['receive_verified','2通目受信',null,'本人確認に使った一般LINEから2通目が届くと、確認済みになります。'],
  ['send_accepted','LINE受付','send','LINEがテスト送信を受け付けると確認済みになります。スマホへの到着は別に確認します。'],
  ['delivery_confirmed','端末で受信',null,'担当者が一般LINEで返信を確かめ、受信のチェックを入れて保存すると確認済みになります。']
]
function savedSettings(c){
  return c.ownership_verified&&c.provider_verified&&c.redelivery_enabled&&c.auto_reply_checked
}
// Explain only evidence available for this connection. Looking at help never
// triggers a request, changes the operator's draft or certifies receipt.
export function explainLineCheck(key,checks,issues={},tester=null,hasCode=false){
  const item=diagnosisItems.find(row=>row[0]===key)
  if(!item)return null
  const [,title,kind,goal]=item
  const result=(reason,steps,target,problem=null)=>({title,goal,reason,steps,target,problem})
  const stage=tester&&testerStage(tester)
  const beforeSend=key==='tester_verified'||key==='receive_verified'
  const afterSend=key==='send_accepted'||key==='delivery_confirmed'
  const waiting=afterSend&&stage==='sending'
  const sendError=afterSend&&!waiting&&(
    stage==='unknown'||issues.send==='unknown'?'unknown':
    ['verify','receive','ready'].includes(stage)?null:
    ['failed','cancelled'].includes(stage)?stage:issues.send
  )
  if(sendError){
    const [reason,advice]=lineGuide(sendError)
    const fix=sendError==='unknown'?'履歴と端末を照合しても結果が分からない場合は、送信時刻と店舗名を管理者に伝えてください。':
      '原因を解消し、未送信であることを確かめてから、新しいコードで接続テストをやり直します。'
    return result(reason,[advice,fix],'history',sendError)
  }
  if(waiting)return result('送信を依頼しました。LINEからの受付結果を待っています。',[
    '重複を防ぐため、もう一度送らずに待ちます。進捗は5秒ごとに更新されます。',
    '受付後に一般LINEで返信を確認し、受信のチェックを入れて保存します。'
  ],'tests')
  if(key==='delivery_confirmed'&&checks.send_accepted)return result('LINEは送信を受け付けました。端末への到着はまだ記録されていません。',[
    '管理・開発権限のない一般LINEで、テストに使った公式LINEのトークを開きます。',
    '「Night PRO LINEの接続テストです。」が届いていれば、受信の確認欄をチェックして保存します。',
    '届いていない場合はチェックせず、送信先、友だち追加、ブロックの有無と送信履歴を確認してください。'
  ],'receipt')
  const blocker=issues.token?'token':kind!=='token'&&issues.webhook?'webhook':null
  if(blocker==='webhook'&&!checks.token_verified&&issues.webhook==='token_first'){
    return result('Webhookの確認には、先にトークンの照合が必要です。',[
      '「トークンだけ再診断」を押し、発行元が一致することを確認します。',
      'トークンが確認済みになったら「Webhookだけ再診断」を押します。'
    ],'token','token_first')
  }
  if(blocker){
    const code=issues[blocker]
    const [reason,advice]=lineGuide(code)
    const steps=code==='webhook_url'
      ?['「専用URLをコピー」を押します。','「LINE Developersを開く」から対象のMessaging API設定へ進み、Webhook URLを貼り付けて保存します。']
      :[advice]
    steps.push('「'+kinds[blocker]+'だけ再診断」を押し、結果を確認します。')
    if(blocker!==kind)steps.push(kinds[blocker]+'が確認済みになったら、ここに表示される次の手順に進みます。')
    return result((blocker===kind?'':'先に'+kinds[blocker]+'の確認が必要です。')+reason,steps,blocker,code)
  }
  const steps=[]
  const missing=lineAttestations(checks).filter(item=>!item.checked&&
    !item.keys.some(k=>k==='non_developer'||k==='delivery_confirmed'))
  let target=missing.length?'form':null
  if(!checks.token_verified){
    steps.push('対象店舗のチャネルIDと「チャネルアクセストークン（長期）」が、同じMessaging APIチャネルのものか確認します。')
    if(!target){
      target='token'
      steps.push('「トークンだけ再診断」を押します。')
    }
  }
  if(kind!=='token'&&!checks.webhook_verified){
    steps.push('LINE Developersで店舗専用のWebhook URLを設定し、「Webhookの利用」をオンにします。')
    if(target!=='form')steps.push('「Webhookだけ再診断」を押し、LINEからの通知が届くか確認します。')
    target??='webhook'
  }
  if(missing.length){
    steps.push('「設定の確認欄へ」を押し、内容を確認した項目にチェックして保存します。未確認のトークンとWebhookは保存時に自動で照合します。')
  }
  const reasons={
    form:'設定の確認記録が足りません。次の項目を確認して保存してください。'+missing.map(row=>'「'+row.label+'」').join('、'),
    token:'トークンの照合がまだ完了していません。',
    webhook:'LINEからこの店舗へ通知が届くか、まだ確認できていません。'
  }
  if(!beforeSend&&!afterSend)return result(reasons[target]||'診断結果を確認してください。',steps,target)
  const why=reasons[target]||(stage==='expired'?'コードの有効期限が切れています。':
    !tester?'この接続で有効なテストコードを確認できていません。':
    !tester.verified_at?'発行したコードと一致する1通目をまだ確認できていません。':
    !tester.received?'本人確認は完了しました。同じ一般LINEからの2通目を待っています。':
    '2通の受信を確認しました。テスト返信の受付はまだ確認できていません。')
  if(!tester||stage==='expired')steps.push('「テストコードを発行」を押します。')
  if(!tester?.verified_at||stage==='expired'){
    steps.push('管理・開発権限のない一般LINEで対象店舗のトークを開き、「接続テスト 」とコードをまとめて1通で送ります。コードだけでは確認できません。')
    if(tester&&!hasCode&&stage!=='expired')steps.push('コードが手元にない場合は、新しいコードを発行してください。')
  }
  if(key!=='tester_verified'&&(!tester?.received||stage==='expired')){
    steps.push('1通目と同じトークで「動作確認」とだけ入力し、別のメッセージとして送ります。')
    if(stage==='receive')steps.push('反映されない場合は、1通目と同じ一般LINEから送ったか、Webhookの利用がオンかを確認して「進捗を更新」を押します。')
  }
  if(afterSend){
    steps.push('2通の受信が表示されたら、対象を確認して「接続テストを1通送る」を一度押し、LINEの受付を待ちます。')
    if(key==='delivery_confirmed')steps.push('一般LINEで返信を確認したら、グレーが解除された受信の確認欄にチェックして保存します。')
  }else if(stage==='verify')steps.push('反映されない場合は、送信先の公式LINEとコードの期限を確認し、「進捗を更新」を押します。')
  return result(why,steps,target||'tests')
}

export function lineDiagnostics({channel:c,prefix,call,refresh,notify,testers=[],agency=false,platform=false}){
  const root=node('section',null,'line-diagnosis')
  root.dataset.connection=c.id
  const checks=c.checks,links=lineSetupLinks(c)
  const form=node('form'),hint=node('small'),fields=[],message=node('p',null,'ld-message')
  form.id='line-console-checks'
  form.append(node('h3','公式LINEの設定確認記録'))
  message.setAttribute('role','status')
  const board=node('div',null,'ld-board'),next=node('div',null,'ld-next'),log=node('details')
  const info=node('p','「未確認」「要確認」を押すと、理由と確認手順が開きます。','ld-instruction')
  const prefixId='line-help-'+c.id
  let selected=null
  next.id=prefixId
  board.setAttribute('role','group')
  board.setAttribute('aria-label','接続診断の項目')
  const tests=node(agency?'section':'details'),controls=node('div',null,'actions'),invitation=node('div'),progress=node('div')
  const sync=node('small'),historyStatus=node('small')
  tests.id='line-tester'
  if(!agency)tests.open=location.hash==='#line-tester'
  let busy=false,issued=null,timer,version=0,history=[],stale=false,expired=false
  function show(text,failed=false){
    message.textContent=text
    message.classList.toggle('ld-error',failed)
    notify(text,failed)
  }
  function button(title,run,primary=false){
    const b=node('button',title,primary?'':'secondary')
    b.type='button'
    b.onclick=()=>void action(run)
    return b
  }
  async function action(run){
    if(busy||!root.isConnected)return
    busy=true
    clearTimeout(timer)
    ++version
    root.classList.add('ld-busy')
    root.setAttribute('aria-busy','true')
    message.textContent='確認中…'
    save.disabled=true
    try{await run()}
    catch(e){
      if(root.isConnected){
        show(e.message||'結果を確認できません。進捗を更新してください。',true)
        await readHistory()
      }
    }finally{
      root.classList.remove('ld-busy')
      root.removeAttribute('aria-busy')
      busy=false
      save.disabled=stale
      if(root.isConnected)schedule()
    }
  }
  function copy(text,done){
    return async()=>{
      try{await navigator.clipboard.writeText(text);show(done)}
      catch{show('コピーできませんでした。表示された文字列を長押ししてコピーしてください。',true)}
    }
  }
  for(const item of lineAttestations(checks)){
    const label=node('label',null,'ld-check'),input=node('input')
    input.type='checkbox';input.name=item.name;input.checked=item.checked
    label.append(input,node('span',item.label))
    form.append(label)
    if(item.keys.some(key=>key==='non_developer'||key==='delivery_confirmed')){
      fields.push({input,label})
      input.setAttribute('aria-describedby','line-receipt-hint')
    }
  }
  hint.id='line-receipt-hint'
  const note=node('label','補足（任意）　担当者と日時は自動記録'),reason=node('input')
  reason.name='reason';reason.maxLength=200;note.append(reason)
  const save=node('button',agency?'確認結果を保存':'確認内容を保存')
  save.type='submit'
  form.append(hint,note,save)
  form.onsubmit=e=>{
    e.preventDefault()
    const data=Object.fromEntries(new FormData(form))
    void action(async()=>{
      const result=await recordAndVerify(c,prefix,call,data)
      if(!root.isConnected)return
      await refresh()
      notify(result)
      const updated=document.querySelector('.line-diagnosis')
      if(updated?.dataset.connection===c.id){
        const feedback=updated.querySelector('.ld-message')
        feedback.textContent=result
        feedback.scrollIntoView({block:'center'})
      }
    })
  }
  function receipt(){
    const locked=checks.send_accepted!==true
    for(const {label,input} of fields){
      input.disabled=locked
      label.classList.toggle('ld-locked',locked)
    }
    hint.textContent=locked?'LINEがテスト送信を受け付けると選べます。上の確認を保存した後、実機テストに進んでください。':
      checks.delivery_confirmed&&checks.non_developer?'一般LINEでの受信を記録済みです。':'LINE受付済みです。一般LINEの端末に届いたことを確認してからチェックして保存してください。'
  }
  const purpose=node('select')
  purpose.setAttribute('aria-label','テスト用途')
  for(const key of c.purpose==='shared'?Object.keys(labels):[c.purpose])purpose.append(new Option(labels[key],key))
  if(c.purpose==='shared')controls.append(purpose)
  const issue=button('テストコードを発行',async()=>{
    issued=await call(prefix+'/tests','POST',{purpose:purpose.value})
    if(!root.isConnected)return
    const text='接続テスト '+issued.code
    invitation.replaceChildren(node('strong','1通目　次の行をすべて送信'),node('pre',text),
      button('1通目をコピー',copy(text,'コピーしました。一般LINEのトークに貼り付けてください。')),
      node('p','2通目　同じトークに「動作確認」とだけ送信'),node('small','有効期限（日本時間） '+date(issued.expires_at)))
    testers=[{...issued,purpose:purpose.value},...testers]
    draw()
    show('テストコードを発行しました。一般LINEから2通送ってください。')
    await update()
  },true)
  controls.append(issue,button('進捗を更新',async()=>{if(await update(true))show('進捗を更新しました。')}))
  tests.append(node(agency?'h3':'summary',agency?'3. 実機の接続テスト':'テスト利用者の登録と送信'),
    node('p','管理・開発権限のない一般LINEから、発行コード付きの1通と「動作確認」を別々に送ります。返信は送信ボタンを押したときだけ、本人宛てに1通送ります。'),
    controls,invitation,sync,progress)
  root.append(form,message,node('h3','接続診断'),info,board,next,historyStatus,log,tests)
  function drawTests(){
    progress.replaceChildren()
    expired=testers.some(t=>!t.send_status&&!active(t))
    if(issued&&(!active(issued)||testers.find(t=>t.id===issued.id)?.verified_at)){
      invitation.replaceChildren()
      issued=null
    }
    issue.disabled=stale||!checks.ownership_verified||!checks.provider_verified
    const prior=node('details')
    prior.append(node('summary','過去のテスト'))
    for(const t of testers){
      const stage=testerStage(t)
      const row=node('div',null,'record')
      row.append(node('strong',(labels[t.purpose]??'テスト')+' · '+(t.verified_at?'本人確認済':'本人確認待ち')+' · '+(t.received?'受信済':'受信待ち')+' · '+(states[t.send_status]??(stage==='expired'?'期限切れ':'未送信'))),
        node('small','有効期限 '+date(t.expires_at)))
      if(pending(t)&&(!issued||t.id===issued.id||working(t)))row.append(node('p',lineGuide(stage)[1]))
      if(stage==='ready'&&!stale&&checks.token_verified&&checks.webhook_verified){
        row.append(button('接続テストを1通送る',async()=>{
          if(testerStage(t)!=='ready')throw new Error('期限と進捗を確認してください。')
          const result=await call(prefix+'/tests/'+t.id+'/send','POST',{})
          if(!root.isConnected)return
          t.send_status=result.status??'queued'
          draw()
          show('テスト送信を登録しました。結果は接続診断で確認できます。')
          await update(true)
        },true))
      }
      if(t===testers[0]||pending(t))progress.append(row)
      else prior.append(row)
    }
    if(prior.children.length>1)progress.append(prior)
  }
  function jump(label,move){
    const b=node('button',label,'secondary')
    b.type='button'
    b.onclick=move
    return b
  }
  function selectItem(key){
    selected=key
    drawGuide()
    board.querySelector('[data-key="'+key+'"]')?.focus({preventScroll:true})
    if(key&&next.getBoundingClientRect().bottom>innerHeight-8)board.scrollIntoView({block:'start'})
  }
  function drawGuide(){
    const latest=kind=>history.find(r=>r.kind===kind)?.issue
    const first=testers[0]
    const saved=savedSettings(checks)
    const focused=board.contains(document.activeElement)?document.activeElement.dataset.key:null
    board.replaceChildren()
    for(const [key,title,kind] of diagnosisItems){
      const error=kind&&latest(kind)
      const done=checks[key]&&(key!=='delivery_confirmed'||checks.non_developer)
      const enabled=!stale&&(!!error||!done)
      if(!enabled&&selected===key)selected=null
      const tile=node(enabled?'button':'div',null,'ld-item'+(error?' ld-review':done?' ld-good':''))
      tile.dataset.key=key
      tile.append(node('span',title),node('strong',error?'要確認':done?'確認済み':'未確認'))
      if(enabled){
        tile.type='button'
        tile.setAttribute('aria-controls',prefixId)
        tile.setAttribute('aria-expanded',String(key===selected))
        tile.onclick=()=>selectItem(key===selected?null:key)
      }
      board.append(tile)
    }
    if(focused)board.querySelector('button[data-key="'+focused+'"]')?.focus({preventScroll:true})
    info.hidden=stale||!board.querySelector('button')
    const help=selected&&explainLineCheck(selected,checks,{token:latest('token'),webhook:latest('webhook'),send:latest('send')},first,!!issued&&first?.id===issued.id)
    const problem=latest('token')||latest('webhook')
    const stage=problem||(!saved?'settings':!checks.token_verified?'token_first':!checks.webhook_verified?'settings':
      first&&pending(first)?testerStage(first):latest('send')||
      (checks.send_accepted?(checks.non_developer&&checks.delivery_confirmed?'complete':'accepted'):first&&first.send_status!=='accepted'?testerStage(first):'test'))
    const [title,body]=lineGuide(stage)
    next.dataset.stage=stage
    next.classList.toggle('ld-review',help?!!help.problem:!!problem||['failed','unknown','expired','cancelled'].includes(stage))
    const buttons=node('div',null,'actions')
    const toReceipt=()=>{const f=fields.find(v=>!v.input.checked)||fields[0];f.input.focus();f.label.scrollIntoView({block:'center'})}
    const toTests=()=>{tests.open=true;tests.scrollIntoView({block:'start'})}
    if(help){
      const head=node('div',null,'ld-info-head')
      head.append(node('strong',help.title+'の進め方'),jump('案内を閉じる',()=>{
        const key=selected
        selectItem(null)
        board.querySelector('[data-key="'+key+'"]')?.focus()
      }))
      const list=node('ol')
      for(const step of help.steps)list.append(node('li',step))
      next.replaceChildren(head,node('strong',help.problem?'診断結果':'今の状態','ld-caption'),node('p',help.reason),
        node('strong','確認済みにする手順','ld-caption'),list,node('strong','完了の目安','ld-caption'),node('p',help.goal,'ld-goal'),buttons)
      if(historyStatus.textContent)head.after(node('p','最新の履歴を取得できていません。以下は前回取得した情報による案内です。「進捗を更新」で再確認してください。','ld-error'))
      if(help.target==='form')buttons.append(jump('設定の確認欄へ',()=>{
        const firstMissing=form.querySelector('input[type=checkbox]:enabled:not(:checked):not([name=non_developer]):not([name=delivery_confirmed])')
        const control=firstMissing||save
        control.focus({preventScroll:true})
        form.scrollIntoView({block:'start'})
      }))
      if(help.target==='history')buttons.append(jump('診断・送信履歴を見る',()=>{log.open=true;log.scrollIntoView({block:'center'})}))
    }else next.replaceChildren(node('strong',title),node('p',body),buttons)
    if(help?help.target==='receipt':stage==='accepted')buttons.append(jump('受信の確認欄へ',toReceipt))
    if(help?help.target==='tests':stage==='test'||stage==='ready')buttons.append(jump('実機テストへ',toTests))
    const settings=help?['token','webhook'].includes(help.target):!!problem
    const problemCode=help?help.problem:problem
    if(settings&&!['busy','unavailable'].includes(problemCode)){
      const link=node('a','LINE Developersを開く','studio-link')
      link.href=problemCode==='wrong_channel'?links.messagingBasics:links.messagingSettings
      link.target='_blank';link.rel='noopener noreferrer';buttons.append(link)
      if(help?help.target==='webhook':latest('webhook')){
        const copyUrl=button('専用URLをコピー',copy(c.webhook_url,'Webhook URLをコピーしました。'))
        buttons.insertBefore(copyUrl,link)
      }
    }
    if(platform)buttons.append(button('ピヨ丸に解決手順を聞く',async()=>{
      message.textContent=''
      window.dispatchEvent(new CustomEvent('npl:piyomaru-diagnose',{detail:{store:c.store_id,issue:stage}}))
    }))
    const retries=node('div',null,'actions')
    for(const item of ['token','webhook']){
      const key=item+'_verified'
      if(help&&help.target!==item)continue
      const retry=button(item==='token'?'トークンだけ再診断':'Webhookだけ再診断',async()=>{
        const result=await call(prefix+'/check-'+item,'POST',{revision:c.revision,...(checks[key]?{inspect:true}:{})})
        if(!root.isConnected)return
        Object.assign(checks,result.checks)
        c.revision=result.revision
        const error=result.diagnostic?.issue
        history.unshift({kind:item,issue:error,at:Date.now()})
        draw()
        if(error){
          message.textContent=''
          notify(lineGuide(error)[0],true)
        }else show(kinds[item]+'を確認しました。')
        await readHistory()
      })
      retry.disabled=stale||(item==='webhook'&&!checks.token_verified)
      retries.append(retry)
    }
    next.append(retries)
    if(problem&&c.status==='connected')next.append(node('small','再診断の結果です。保存済みの接続設定や配信状態は変えていません。'))
    if(stale)next.replaceChildren(node('p','設定が更新されました。画面を再読み込みして最新の状態をご確認ください。'))
  }
  function draw(){
    receipt()
    drawGuide()
    save.disabled=busy||stale
    log.replaceChildren(node('summary','診断・送信履歴（直近30件）'))
    for(const row of history)log.append(node('p',date(row.at)+'　'+kinds[row.kind]+' · '+(row.issue?lineGuide(row.issue)[0]:'成功')))
    if(!history.length)log.append(node('p','表示できる記録はありません。'))
    drawTests()
  }
  async function readHistory(id=version){
    try{
      const result=await call(prefix+'/diagnostics')
      if(!root.isConnected||id!==version)return
      if(result.revision!=null&&result.revision!==c.revision)stale=true
      const hadAcceptance=checks.send_accepted
      if(!stale&&result.proof)Object.assign(checks,result.proof)
      if(!hadAcceptance&&checks.send_accepted&&!checks.delivery_confirmed)show('LINE受付済みです。端末で受信を確認し、最後の項目を保存してください。')
      history=result.history
      historyStatus.textContent=''
      draw()
    }catch{
      if(id===version){
        historyStatus.textContent='診断履歴を取得できません。「進捗を更新」で再確認してください。'
        if(selected)drawGuide()
      }
    }
  }
  // Poll only this connection's pending tests. Never submit a form, re-run
  // a LINE check or send a test as a side-effect of rendering / polling.
  function schedule(){
    clearTimeout(timer)
    if(stale||busy||!root.isConnected||!testers.some(pending))return
    timer=setTimeout(async()=>{
      if(!root.isConnected)return
      if(!document.hidden)await update()
      else if(!testers.some(pending))draw()
      schedule()
    },5000)
  }
  async function update(force=false){
    const id=++version
    try{
      const rows=await call(prefix+'/tests')
      if(!root.isConnected||id!==version)return
      const changed=JSON.stringify(rows)!==JSON.stringify(testers)
      testers=rows
      sync.textContent=rows.some(pending)?'テストの進捗を自動更新中（5秒ごと）':''
      if(force||changed||(!expired&&rows.some(t=>!t.send_status&&!active(t)))||historyStatus.textContent){
        await readHistory(id)
        if(id===version&&historyStatus.textContent)draw()
      }
      return true
    }catch{
      if(id===version){
        sync.textContent='進捗が取得できません。「進捗を更新」を押してください。'
        if(force)await readHistory(id)
      }
      return false
    }
  }
  draw()
  setTimeout(async()=>{if(root.isConnected&&!busy){await update(true);schedule()}},0)
  return root
}
