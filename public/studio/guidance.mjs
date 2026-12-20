// A dedicated trigger distinguishes a single opt-in reminder from normal form
// scenarios. Never reinterpret an existing form flow based on its name.
export const pendingTrigger='first_unbooked'
export function reminderDraft(channel,body,minutes=1440){
  return {purpose:'recruitment',trigger:pendingTrigger,channel,name:'未予約の人に再案内',
    windowStart:'00:00',windowEnd:'23:59',daily:1,weekly:1,cooldownDays:30,rejoin:false,missingAssignee:'manager',holidays:[],
    entry:'wait',nodes:[
      {id:'wait',type:'wait',name:'初回応募から待機',mode:'delay',minutes,next:'check'},
      {id:'check',type:'branch',name:'面談を予約したか確認',condition:'booked',tag:'',yes:'end',no:'notice'},
      {id:'notice',type:'message',category:'service',name:'未予約の人への案内',body,next:'end'},
      {id:'end',type:'end',name:'終了'}]}
}
export function safeReminder(g){
  const find=id=>g.nodes.find(n=>n.id===id)
  const w=find(g.entry),b=find(w?.next),m=find(b?.no),end=find(b?.yes)
  return g.purpose==='recruitment'&&!g.rejoin&&g.nodes.length===4&&
    w?.type==='wait'&&w.mode==='delay'&&Number.isInteger(w.minutes)&&w.minutes>=60&&w.minutes<=10080&&
    b?.type==='branch'&&b.condition==='booked'&&end?.type==='end'&&m?.type==='message'&&
    m.category==='service'&&!m.rich&&!m.tagGuard&&m.next===end.id&&typeof m.body==='string'&&m.body.includes('{{interview_link}}')
}
export function pendingCandidate(g){
  return g.trigger===pendingTrigger||g.trigger==='tag_added'&&g.triggerTag==='interview_pending'||
    g.trigger==='form'&&g.nodes.some(n=>n.type==='wait')&&g.nodes.some(n=>n.type==='message')
}
export function comparePublished(g,other){
  if(g.channel!==other.channel||g.purpose!==other.purpose)return false
  return g.trigger===other.trigger&&(g.trigger!=='tag_added'||g.triggerTag===other.triggerTag)||
    (g.trigger===pendingTrigger||other.trigger===pendingTrigger)&&pendingCandidate(g)&&pendingCandidate(other)
}
export function branchText(n,key){
  const yes=key==='yes'
  if(n.condition==='age_min')return (n.minAge??'指定')+(yes?'歳以上':'歳未満・未回答')
  if(n.condition==='age_max')return (n.maxAge??'指定')+(yes?'歳以下':'歳超・未回答')
  const outcomes={booked:['予約済み','未予約'],consent:['通知の同意あり','同意なし'],adult:['20歳以上と確認済み','20歳以上と未確認'],
    responded:['返信あり','返信なし'],assigned:['担当者あり','担当者なし'],tag:['指定タグあり','指定タグなし'],
    all:['すべて満たす','満たさない条件あり'],any:['いずれかを満たす','該当なし']}
  return outcomes[n.condition]?.[yes?0:1]??(yes?'条件に一致':'条件に該当しない')
}
export function branchSummary(flow,branch,key){
  const target=flow.nodes.find(n=>n.id===branch[key])
  const outcome=!target?'未接続':target.type==='end'?'送らず終了':target.type==='message'?'「'+target.name+'」を送信':target.name
  return branchText(branch,key)+' → '+outcome
}
const urlPattern=/https?:\/\/[^\s<>"'「」、。]+/gi
export function fixedLinks(flow){
  return [...new Set(flow.nodes.filter(n=>n.type==='message').flatMap(n=>[
    ...(n.body.match(urlPattern)??[]),n.rich?.imageUrl,...(n.rich?.buttons??[]).map(b=>b.url)
  ]).filter(x=>/^https?:\/\//i.test(x)))]
}

// A single replacement pass prevents a replacement URL from being rewritten
// as another mapping. Removing an optional link drops its button too.
export function remapLinks(draft,map){
  for(const n of draft.nodes){
    if(n.type!=='message')continue
    n.body=n.body.replace(urlPattern,url=>map.get(url)??url)
    if(!n.rich)continue
    if(map.has(n.rich.imageUrl))n.rich.imageUrl=map.get(n.rich.imageUrl)
    n.rich.buttons=n.rich.buttons.map(b=>({...b,url:map.get(b.url)??b.url})).filter(b=>b.url)
  }
  return draft
}

// Only claim a relative time for paths whose waits are known and unambiguous.
export function messageTiming(graph){
  const byId=new Map(graph.nodes.map(n=>[n.id,n]))
  const seen=new Map(),queue=[[graph.entry,0]]
  while(queue.length){
    const [id,delay]=queue.shift(),n=byId.get(id)
    if(!n)continue
    if(seen.has(id)&&(seen.get(id)===null||seen.get(id)===delay))continue
    const t=seen.has(id)?null:delay
    seen.set(id,t)
    if(n.type==='branch')queue.push([n.yes,t],[n.no,t])
    else if(n.next)queue.push([n.next,n.type!=='wait'?t:n.mode==='delay'&&t!==null&&Number.isInteger(n.minutes)?t+n.minutes:null])
  }
  return graph.nodes.filter(n=>n.type==='message').map(n=>{
    const time=seen.get(n.id)
    return time==null?'分岐・日時設定による':time===0?'開始時':time%60?'開始から'+time+'分後':'開始から'+time/60+'時間後'
  })
}
