import {createPractice,hour} from './practice.mjs?v=routes-20261221'

function el(tag,text,cls){
  const n=document.createElement(tag)
  if(cls)n.className=cls
  if(text!=null)n.textContent=text
  return n
}
function btn(text,fn,cls){
  const b=el('button',text,cls)
  b.type='button';b.onclick=fn
  return b
}

export function openPractice(options){
  if(document.getElementById('practice'))return
  const {editRoute,...data}=options
  const snapshot=structuredClone(data)
  let game=createPractice(snapshot),panel='talk',day=1
  if(snapshot.example)for(const text of ['応募する','通知ありで応募',...snapshot.example.steps])game.send(text)
  const dialog=el('dialog')
  dialog.id='practice'
  dialog.setAttribute('aria-labelledby','practice-title')
  const head=el('div',null,'pr-head'),brand=el('div'),title=el('h2','模擬LINE')
  title.id='practice-title'
  brand.append(title,el('span','練習専用 · 実送信なし','pr-badge'))
  const close=btn('閉じる',()=>dialog.close(),'pr-close')
  head.append(brand,close)
  const context=el('div',null,'pr-context')
  const caption=[snapshot.store,snapshot.channel].filter(Boolean).join(' ／ ')
  context.append(el('strong',caption),el('span',snapshot.caption,'pr-source'),el('span','仮名でお試しください。実予約・Google連携・通数消費なし。'))
  const desk=el('div',null,'pr-desk'),left=el('section',null,'pr-left'),side=el('aside',null,'pr-side')
  const tools=el('div',null,'pr-tools'),talk=el('div',null,'pr-talk')
  talk.setAttribute('role','log');talk.setAttribute('aria-label','応募者と店舗の模擬トーク')
  talk.tabIndex=0
  const choices=el('div',null,'pr-choices')
  const editor=el('div',null,'pr-editor'),input=el('input')
  input.type='text';input.maxLength=500;input.autocomplete='off';input.spellcheck=false
  input.setAttribute('aria-label','応募者として入力')
  const send=btn('送信',submit,'pr-primary')
  input.oninput=()=>{send.disabled=!input.value.trim()}
  input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing&&e.keyCode!==229){e.preventDefault();submit()}}
  editor.append(input,send)
  const screen=el('div',null,'pr-screen')
  left.append(tools,talk,choices,editor,screen)
  desk.append(left,side);dialog.append(head,context,desk)
  dialog.addEventListener('keydown',e=>e.stopPropagation())
  dialog.addEventListener('cancel',e=>{if(panel!=='talk'){e.preventDefault();show('talk')}})
  dialog.addEventListener('close',()=>{input.value='';dialog.replaceChildren();dialog.remove()},{once:true})
  function show(name){
    panel=name
    render()
    if(panel!=='talk'){screen.scrollTop=0;screen.querySelector('button')?.focus({preventScroll:true})}
  }
  function act(fn){
    fn();show('talk')
  }
  function reply(text){
    input.value='';act(()=>game.send(text))
  }
  function submit(){
    const text=input.value.trim()
    if(!text||input.disabled||panel!=='talk')return
    reply(text)
  }
  function reset(){
    input.value='';day=1
    act(()=>{game=createPractice(snapshot)})
  }
  function startBooking(){day=1;show('calendar')}
  function drawCalendar(){
    const g=game,slots=g.slots(),dates=[...new Set(slots.map(t=>g.format(t).split(' ')[0]))]
    screen.append(el('h3',g.state.booking?'変更する日時を選ぶ':'面接日時を選ぶ'),
      el('p','練習用の7日間です。実店舗の空き枠は参照しません。対面・30分（店舗時間）'))
    const ds=el('div',null,'pr-days')
    dates.forEach((date,i)=>{
      const b=btn(date,()=>{day=i;render();screen.querySelector('[aria-pressed=true]')?.focus({preventScroll:true})})
      b.append(el('small',g.weekday(slots.find(t=>g.format(t).startsWith(date)))))
      b.setAttribute('aria-pressed',String(i===day));ds.append(b)
    })
    const times=el('div',null,'pr-times')
    for(const t of slots.filter(t=>g.format(t).startsWith(dates[day]))){
      times.append(btn(g.format(t).slice(-5),()=>act(()=>g.request(t))))
    }
    screen.append(ds,el('h4',dates[day]+' の空き時間'),times,el('p','時間を選ぶとトークに戻ります。「この内容を確定」を押すまで予約は変わりません。'))
  }
  function drawControls(box){
    const {state:s}=game
    box.append(el('h3','練習中の状態'),el('p',game.hint(),'pr-guide'))
    if(s.booking)box.append(el('strong','予約　'+game.format(s.booking)))
    box.append(el('h4','採用タグ'))
    const badge=el('div',null,'pr-tags')
    for(const t of s.tags)badge.append(el('span',game.label(t)))
    if(!s.tags.size)badge.append(el('small','まだタグはありません'))
    box.append(badge)
    if(!snapshot.catalog?.enabled)box.append(el('small','店舗の自動タグ設定はオフ、または取得できていません。'))
    const actions=el('div',null,'pr-actions')
    actions.append(btn(s.blocked?'ブロック解除':'ブロック',()=>act(game.block)),btn('最初からやり直す',reset))
    box.append(actions)
    const reasons=s.history.filter(x=>x.kind==='skip')
    box.append(el('h4','届かなかった理由'))
    if(!reasons.length)box.append(el('small','今のところ配信の見送りはありません。'))
    for(const r of reasons.slice(-4).reverse())box.append(el('p',game.format(r.at)+'　'+r.text,'pr-cause'))
    box.append(el('p','閉じると練習内容は消えます。実際の配信設定や利用上限は照合しません。公開前のテストは別途行ってください。','pr-fine'))
  }
  function drawChoices(){
    const {state:s}=game
    choices.replaceChildren()
    const add=(text,fn,cl)=>choices.append(btn(text,fn,cl))
    if(s.blocked){add('ブロックを解除する',()=>act(game.block),'pr-primary');return}
    if(s.pending){
      add('この内容を確定',()=>act(game.confirm),'pr-primary')
      add('戻る',()=>act(game.dismiss));return
    }
    if(['invited','off','closed'].includes(s.stage))add('応募する',()=>reply('応募する'),'pr-primary')
    if(s.stage==='consent')for(const text of ['通知ありで応募','通知なしで応募'])add(text,()=>reply(text),text.includes('あり')?'pr-primary':'')
    if(['question','post_question'].includes(s.stage))for(const text of s.choices??[])add(text,()=>reply(text),'pr-primary')
    if(s.stage==='branch_review')add('担当者から再開',()=>act(game.retry))
    if(s.routeKey&&editRoute)add('この判定条件を編集',()=>{dialog.close();editRoute(s.routeKey)})
    if(game.offerFollowup())add('追加質問に回答',()=>reply('追加質問に回答'),'pr-primary')
    if(s.stage==='review')add('担当者から再入力を依頼',()=>act(game.retry))
    if(s.stage==='hold')add('別の年齢で最初から試す',reset)
    if(s.ack)add('OK',()=>reply('OK'))
    if(game.canBook()){
      if(!s.booking)add('面接予約カレンダーを開く',startBooking,'pr-primary')
      else{
        add('日程変更',startBooking)
        add('予約をキャンセル',()=>act(()=>game.request(null)))
      }
    }
    if(s.booking&&s.booking<=s.now)add('もう一度応募を試す',reset)
  }
  function render(){
    const {state:s}=game,normal=panel==='talk'
    screen.hidden=normal;screen.replaceChildren()
    if(!normal){
      screen.append(btn('‹ トークへ戻る',()=>show('talk'),'pr-back'))
      if(panel==='calendar')drawCalendar()
      else drawControls(screen)
    }
    talk.hidden=!normal;editor.hidden=!normal;tools.hidden=!normal
    const now=el('strong','模擬時刻　'+game.format(s.now),'pr-clock')
    const upcoming=game.next()
    const jump=btn('次の予定へ',()=>act(()=>game.advance(upcoming.at)))
    jump.disabled=!upcoming||!!s.pending
    jump.title=upcoming?game.format(upcoming.at)+' '+upcoming.kind:'次の予定はありません'
    const time=btn('24時間進める',()=>act(()=>game.advance(s.now+24*hour)))
    time.disabled=!!s.pending
    const more=btn('タグ・操作 '+s.tags.size,()=>show('controls'),'pr-more')
    tools.replaceChildren(now,time,jump,more)
    const log=document.createDocumentFragment()
    let last=''
    for(const row of s.history){
      const stamp=game.format(row.at)
      if(stamp!==last){log.append(el('time',stamp));last=stamp}
      const bubble=el('div',row.text,'pr-'+row.kind)
      if(row.kind==='shop'||row.kind==='me')bubble.setAttribute('aria-label',(row.kind==='me'?'応募者':'店舗')+'　'+row.text)
      if(row.kind==='skip')bubble.prepend(el('strong','送られない理由　'))
      log.append(bubble)
    }
    talk.replaceChildren(log)
    drawChoices()
    choices.hidden=!normal||!choices.childElementCount
    input.disabled=s.blocked||!!s.pending
    input.placeholder=s.blocked?'ブロック中':s.pending?'確定または戻るを選択':({name:'仮名を入力',station:'最寄駅を入力（例 テスト駅）',age:'年齢を入力（例 ２５さい）'})[s.stage]??'応募者として返信'
    send.disabled=input.disabled||!input.value.trim()
    side.replaceChildren();drawControls(side)
    if(normal)talk.scrollTop=talk.scrollHeight
  }
  document.body.append(dialog)
  dialog.showModal()
  render()
}
