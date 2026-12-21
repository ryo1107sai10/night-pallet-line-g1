import {branchSummary,pendingTrigger} from './guidance.mjs'
import {formatMinutes} from './studio-tools.mjs'

const el=(tag,text,cl)=>{
  const x=document.createElement(tag)
  if(text!=null)x.textContent=text
  if(cl)x.className=cl
  return x
}
const steps=['目的を選ぶ','編集・保存','テスト','公開前の確認','公開完了']
export function progress(current){
  const list=el('ol',null,'guide-progress')
  list.setAttribute('aria-label','公開までの手順')
  steps.forEach((title,i)=>{
    const item=el('li',(i+1)+' '+title)
    if(i===current)item.setAttribute('aria-current','step')
    list.append(item)
  })
  return list
}
export function collisionPanel(existing,proposed){
  const panel=el('section',null,'guide-overlap')
  panel.append(el('h3','同じ応募者に複数の案内が届く可能性があります'))
  const compare=el('div',null,'guide-pair')
  for(const [label,list] of [['すでにある案内',existing],['今回の内容',proposed]]){
    const col=el('div');col.append(el('strong',label))
    for(const x of list){col.append(el('small',x.name),el('p',x.body.replace(/\{\{\s*booking\s*\}\}/g,'［予約日時］').replace(/\{\{\s*interview_link\s*\}\}/g,'［本人専用の予約URL］')))}
    compare.append(col)
  }
  panel.append(compare,el('p','送信時刻と内容を確認してください。1通にまとめる場合は既存の文面を編集し、追加分を下書きに残します。'))
  return panel
}
export function renderMap(root,{store,channel,channels,flows,intake,button,field,openBasic,edit,copy,changeLine,remind,triggerText,refresh,practice}){
  const head=el('div',null,'guide-head'),intro=el('div')
  intro.append(el('small','初心者モード　／　'+store.name),el('h2','配信内容を確認'))
  head.append(intro,field('表示する公式LINE',channel.id,changeLine,{items:Object.fromEntries(channels.map(c=>[c.id,c.label+(c.basic_id?' '+c.basic_id:'')]))}),button('最新の状態に更新',refresh))
  root.replaceChildren(head,progress(0))
  const grid=el('div',null,'guide-grid')
  const main=el('section',null,'guide-main'),side=el('section',null,'guide-side')
  grid.append(main,side);root.append(grid)
  const basic=channel.purpose==='recruitment'
  if(basic&&intake.readiness.length){
    const issues=el('details',null,'guide-issues')
    issues.append(el('summary','基本の型の配信準備を確認（'+intake.readiness.length+'件）'),...intake.readiness.map(x=>el('p',x)))
    main.append(issues)
  }
  const rows=flows.filter(s=>s.graph.channel===channel.id||s.live?.channel===channel.id)
  const heading=el('div',null,'guide-row-head')
  heading.append(el('h3',basic?'応募から面談まで':'このLINEのステップ'))
  if(channel.stopped)heading.append(el('strong','公式LINEは停止中','held-note'))
  main.append(heading)
  function row(label,detail,status,fn,category){
    const tile=el('div',null,'guide-line')
    const info=el('div');info.append(el('strong',label),el('span',detail))
    tile.append(info,el('span',status,'pill '+category))
    if(fn){const b=button('編集',fn);b.setAttribute('aria-label',label+'を編集');tile.append(b)}
    main.append(tile)
  }
  function drawFlow(s){
    const status=s.stopped?'停止中':s.live?(s.matches?'公開中':'公開中・下書きあり'):s.state==='tested'?'テスト済み':s.state==='approved'?'承認済み':'下書き'
    const box=el('section',null,'guide-flow')
    const top=el('div',null,'guide-row-head')
    top.append(el('strong',s.graph.name),el('span',status,'pill '+(s.live&&!s.stopped?'good':'warn')))
    box.append(top)
    if(s.updated_at)box.append(el('small','作成者 '+(s.creator??'デモ担当')+' ／ 最終更新 '+new Date(s.updated_at).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})+'（日本時間）'))
    if(!s.matches)box.append(el('small','残りの確認　'+({draft:'テスト → 公開',tested:'変更点・重複の確認 → 公開',approved:'対象店舗・内容の最終確認 → 公開'})[s.state]))
    const versions=[[s.live,s.stopped?'停止中':'公開中 v'+s.published_version],[s.matches?null:s.graph,'下書き']]
    for(const [g,title] of versions){
      if(!g)continue
      const detail=el('details'),desc=el('summary',title+'　'+triggerText(g.trigger))
      detail.append(desc)
      if(g.channel!==channel.id)detail.append(el('p','別の公式LINEに設定されています。'))
      for(const n of g.nodes){
        if(n.type==='branch')for(const key of ['yes','no'])detail.append(el('p',branchSummary(g,n,key)))
        if(n.type==='message')detail.append(el('p',n.body.slice(0,300)+(n.body.length>=300?'…':''),'guide-body'))
        if(n.type==='wait')detail.append(el('small',n.mode==='delay'?formatMinutes(n.minutes)+'待機':n.name))
      }
      box.append(detail)
    }
    const acts=el('div',null,'guide-buttons')
    acts.append(button('編集する',()=>edit(s.id,'edit')),button('他店舗へコピー',()=>copy(s.id)))
    if(!s.matches)acts.append(button(s.state==='draft'?'テストへ進む':'公開確認へ進む',()=>edit(s.id,s.state==='draft'?'test':'review'),'primary'))
    if(s.graph.channel===channel.id)acts.append(button('この案内を模擬LINEで試す',()=>edit(s.id,'practice')))
    box.append(acts);side.append(box)
  }
  const pending=rows.find(s=>s.graph.trigger===pendingTrigger||s.live?.trigger===pendingTrigger)
  if(basic){
    heading.append(button('模擬LINEで体験する',practice,'practice-start'))
    main.append(el('small','最新の下書きで練習できます。実際のLINEには送りません。'))
    const a=intake.live,d=intake.draft
    const line=(key,title,detail,mode='basic')=>{
      const extras=cfg=>(cfg.questions??[]).filter(q=>(key==='age'&&q.after!=='confirm')||(key==='confirm'&&q.after==='confirm'))
      const count=extras(a??d).length
      if(count)detail+=' ／ 追加質問・案内 '+count+'件'
      const routes=extras(a??d).reduce((n,q)=>n+(q.routes?.length??0),0)
      if(routes)detail+=' ／ 分岐 '+routes+'件'
      const changed=a&&(JSON.stringify(extras(a))!==JSON.stringify(extras(d))||(JSON.stringify(a[key])!==JSON.stringify(d[key])||key==='age'&&(a.name!==d.name||a.station!==d.station)||key==='confirm'&&(a.faqUrl!==d.faqUrl||a.mapUrl!==d.mapUrl)||key==='reminder'&&a.reminder3h!==d.reminder3h||key==='age'&&(JSON.stringify(a.ageGate)!==JSON.stringify(d.ageGate)||JSON.stringify(a.faqs)!==JSON.stringify(d.faqs))))
      const status=intake.stopped?'停止中':a?(changed?'公開中・変更あり':'公開中'):intake.revision?'下書き':'未設定'
      const txt=key==='reminder'&&!(a??d).reminder3h?'3時間前の通知はオフ':detail
      row(title,txt,status,()=>openBasic(mode,key),a&&!changed?'good':'warn')
    }
    line('greeting','友だち追加','応募の挨拶と同意の確認')
    line('unblock','ブロック解除',({custom:'専用の案内',same:'友だち追加と共通',off:'自動案内なし'})[(a??d).unblock?.mode??'same'],'refollow')
    line('age','応募の受付','名前・最寄駅・年齢の質問')
    line('thanks','回答後の予約案内','条件に合う人に予約リンクを案内')
    row('未予約の人に再案内',pending?'初回応募から'+formatMinutes((pending.live?.trigger===pendingTrigger?pending.live:pending.graph).nodes.find(n=>n.type==='wait')?.minutes)+'後に最大1通':'初回応募から24時間後に1通（初期値）',
      !pending?'未設定':pending.stopped?'停止中':pending.live?'公開中':'下書き',remind,pending?.live&&!pending.stopped?'good':'warn')
    line('confirm','面談確定通知','予約日時と変更方法を案内')
    line('reminder','面談の3時間前','来店予定の確認')
    main.append(el('p',a?'ここには公開中の設定を表示しています。編集画面では最新の下書きが開きます。':'基本の型は未公開です。標準の予約通知や別のシナリオは個別に動作します。','field-hint'))
  }
  side.append(el('h3',basic?'追加の案内':'シナリオ一覧'))
  if(channel.purpose!=='customer')side.append(button(pending?'未予約の再案内を開く':'未予約の人に再案内',remind,'primary'))
  if(!rows.length)side.append(el('p','まだ案内がありません。「新しいステップを作成」から目的を選んでください。','field-hint'))
  for(const s of rows)drawFlow(s)
  if(!basic){main.append(el('p','各シナリオを開くと、送信のきっかけや文面を確認できます。'));main.append(...side.children);side.remove();grid.classList.add('single')}
  root.append(el('p','「公開中」は設定の状態です。実際の配信には店舗とLINEの配信許可、応募者の同意などが必要です。','field-hint'))
}
