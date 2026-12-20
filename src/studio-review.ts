import {Fault,forbidden,type Actor,type DB} from './core.js'
import type {Graph} from './scenario.js'
import {comparePublished,pendingTrigger,messageTiming} from '../public/studio/guidance.mjs'
import type {IntakeSettings} from '../public/studio/interview-intake-template.mjs'

// Only compare immutable published versions. A draft can point to a different LINE.
export async function activeFlows(db:DB,store:string,channel:string){
  const {rows}=await db.query<{id:string;version:number;graph:Graph}>(`SELECT s.id,v.version,v.graph
    FROM scenario s JOIN scenario_version v ON v.store_id=s.store_id AND v.scenario_id=s.id AND v.version=s.published_version
    WHERE s.store_id=$1 AND v.graph->>'channel'=$2 AND NOT s.stopped AND NOT s.is_template`,[store,channel])
  return rows
}

export async function studioMap(db:DB,actor:Actor,store:string){
  if(!['admin','manager'].includes(actor.role))throw forbidden()
  const {rows}=await db.query<{id:string;graph:Graph;live:Graph|null}>(`SELECT s.id,s.state,s.revision,s.updated_at,s.stopped,s.published_version,
    CASE WHEN s.created_by=$2 THEN '自分' WHEN a.platform_actor THEN '監督者'
      ELSE '担当者 '||left(s.created_by::text,8) END AS creator,
    s.graph,v.graph AS live,coalesce(v.graph=s.graph,false) AS matches
    FROM scenario s LEFT JOIN scenario_version v ON v.store_id=s.store_id AND v.scenario_id=s.id AND v.version=s.published_version
    LEFT JOIN staff a ON a.tenant_id=s.tenant_id AND a.id=s.created_by
    WHERE s.store_id=$1 AND NOT s.is_template ORDER BY s.updated_at DESC,s.id`,[store,actor.id])
  const summary=(g:Graph|null)=>g&&({name:g.name,channel:g.channel,trigger:g.trigger,purpose:g.purpose,triggerTag:g.triggerTag,
    nodes:g.nodes.map(n=>n.type==='message'?{id:n.id,type:n.type,name:n.name,body:n.body.slice(0,300)}:n.type==='branch'?n:n.type==='wait'?n:{id:n.id,type:n.type,name:n.name})})
  return rows.map(({graph,live,...meta})=>({...meta,graph:summary(graph),live:summary(live)}))
}
export async function reviewOverlaps(db:DB,store:string,id:string,g:Graph){
  const others=(await activeFlows(db,store,g.channel)).filter(r=>r.id!==id&&comparePublished(g,r.graph))
  const {rows:[intake]}=g.purpose==='recruitment'?await db.query<{live:IntakeSettings}>(
    'SELECT live FROM recruitment_intake WHERE store_id=$1 AND channel_id=$2 AND live IS NOT NULL',[store,g.channel]):{rows:[]}
  const related=others.map(({id,version,graph})=>({id,version,name:graph.name,trigger:graph.trigger,
    timing:messageTiming(graph),messages:graph.nodes.filter(n=>n.type==='message').map(n=>n.body)}))
  const blocked=!!intake&&['follow','form'].includes(g.trigger)?'基本の型と開始案内が重なります。公開中の設定は変更せず、基本の型を編集してください。':
    others.some(o=>g.trigger===pendingTrigger||o.graph.trigger===pendingTrigger)?'未予約の再案内が重なる可能性があります。既存の案内を確認し、重複を解消してください。':''
  const confirm=g.trigger==='interview_booked'&&g.nodes.some(n=>n.type==='message')?intake?.live.confirm??'面談予約が確定しました。［予約日時・変更方法］（標準通知が有効な場合）':''
  return {related,blocked,confirm,intakeActive:!!intake}
}
export async function verifyOverlaps(db:DB,store:string,id:string,g:Graph,reason?:string){
  const review=await reviewOverlaps(db,store,id,g)
  if(review.blocked)throw new Fault(409,'OVERLAP',review.blocked)
  if(review.intakeActive&&review.confirm&&!reason?.trim())
    throw new Fault(409,'SEPARATE_REASON','公開中の配信と重なる可能性があります。再確認のうえ別送の理由を記入してください。')
}
