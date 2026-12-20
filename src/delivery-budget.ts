import type { DB, Actor, Config } from './core.js'
import {audit, conflict, forbidden} from './core.js'
import {lockDispatch} from './dispatch-lock.js'
import {channel,channelCredentials,type LineAPI,type LineQuota} from './line.js'

type Location={id:string;timezone:string;monthly_limit:number|null;notification_reserve_percent:number}
type Usage={monthly:number;daily:number;weekly:number;channel_count:number;in_flight:number}
type Dispatch={channel:string;quota:LineQuota|null;kind?:string}
const protectedKinds=new Set(['interview_confirm','interview_reminder','interview_reminder_3h','interview_request','interview_request_result'])

export function budgetSummary(store:Pick<Location,'monthly_limit'|'notification_reserve_percent'>,
  counts:Pick<Usage,'monthly'|'channel_count'|'in_flight'>,quota:LineQuota|null){
  const local=store.monthly_limit,pct=store.notification_reserve_percent
  const line=quota?.limit??null
  const localLeft=local===null?null:Math.max(0,local-counts.monthly)
  const lineLeft=line===null?null:Math.max(0,line-quota!.used)
  // Keep legacy sending decisions unchanged. In automatic and protected modes also
  // account for concurrent submissions and usage LINE may not yet have reported.
  const guarded=local===null||pct>0
  const channelLeft=line===null?null:guarded
    ?Math.max(0,line-Math.max(counts.channel_count,quota!.used+counts.in_flight)):lineLeft
  const min=(a:number|null,b:number|null)=>a===null?b:b===null?a:Math.min(a,b)
  const limit=min(local,line)
  const left=quota===null?null:min(localLeft,channelLeft)
  const reserve=limit===null?null:Math.floor(limit*pct/100)
  const ordinary=left===null||reserve===null?null:Math.max(0,left-reserve)
  const ratio=(used:number,cap:number|null)=>cap===null?0:cap===0?1:used/cap
  const percent=Math.min(100,Math.floor(100*Math.max(ratio(counts.monthly,local),ratio(quota?.used??0,line))+1e-8))
  const warning=percent>=100?100:percent>=90?90:percent>=80?80:0
  return {line_limit:line,line_used:quota?.used??null,line_remaining:lineLeft,store_remaining:localLeft,
    remaining:left,ordinary,reserve,percent,warning}
}

export function budgetBlock(location:Location,counts:Usage,dispatch?:Dispatch){
  if(location.monthly_limit!==null&&counts.monthly>=location.monthly_limit)return '店舗の月次配信上限に達しました'
  if(!dispatch)return null
  if(!dispatch.quota)return 'LINEの通数を確認できません'
  const summary=budgetSummary(location,counts,dispatch.quota)
  if(summary.remaining===null)return 'LINEの上限が未設定です。店舗の手動上限を設定してください'
  if(summary.remaining<=0)return 'LINEの月間通数に達しました'
  if(summary.ordinary===0&&!protectedKinds.has(dispatch.kind??''))return '面接通知用の通数を確保しています'
  return null
}

export async function deliveryScope(db:DB,channel:string){
  const {rows:[state]}=await db.query<{version:string}>(`SELECT concat_ws(':',t.delivery_version,s.delivery_version,c.delivery_version) AS version
    FROM channel c JOIN store s ON s.id=c.store_id JOIN tenant t ON t.id=s.tenant_id WHERE c.id=$1`,[channel])
  return state.version
}

async function usage(db:DB,location:Location,customer:string|null,except?:string,channelId?:string){
  const {rows:[counts]}=await db.query<Usage>(`
    WITH relevant AS (
      SELECT id,channel_id,status,customer_id,category,coalesce(accepted_at,first_attempt_at) AS at FROM automatic_send
      WHERE store_id=$1 AND status IN ('accepted','submitting','unknown')
      UNION ALL
      SELECT id,channel_id,status,customer_id,'marketing',coalesce(accepted_at,first_attempt_at) FROM campaign_delivery
      WHERE store_id=$1 AND status IN ('accepted','submitting','unknown')
      UNION ALL
      SELECT id,channel_id,status,NULL::uuid,'service',coalesce(accepted_at,first_attempt_at) FROM service_delivery
      WHERE store_id=$1 AND status IN ('accepted','submitting','unknown')
      UNION ALL
      SELECT id,channel_id,status,NULL::uuid,'service',coalesce(accepted_at,first_attempt_at) FROM applicant_send
      WHERE store_id=$1 AND status IN ('accepted','submitting','unknown')
      UNION ALL
      SELECT id,channel_id,status,NULL::uuid,'test',attempted_at FROM test_send
      WHERE store_id=$1 AND status IN ('accepted','submitting','unknown')
    )
    SELECT count(*) FILTER (WHERE channel_id=$5 AND at>=date_trunc('month',now() AT TIME ZONE $3) AT TIME ZONE $3)::int AS channel_count,
      count(*) FILTER (WHERE channel_id=$5 AND status='submitting' AND at>=date_trunc('month',now() AT TIME ZONE $3) AT TIME ZONE $3)::int AS in_flight,
      count(*) FILTER (WHERE at>=date_trunc('month',now() AT TIME ZONE $3) AT TIME ZONE $3)::int AS monthly,
      count(*) FILTER (WHERE customer_id=$2 AND category='marketing'
        AND (at AT TIME ZONE $3)::date=(now() AT TIME ZONE $3)::date)::int AS daily,
      count(*) FILTER (WHERE customer_id=$2 AND category='marketing' AND at>=now()-interval '7 days')::int AS weekly
    FROM relevant WHERE ($4::uuid IS NULL OR id<>$4)`,[location.id,customer,location.timezone,except??null,channelId??null])
  return counts
}

export async function messageBudget(db:DB,location:Location,customer:string|null,
  frequency?:{daily:number;weekly:number},except?:string,dispatch?:Dispatch) {
  const counts=await usage(db,location,customer,except,dispatch?.channel)
  const hold=budgetBlock(location,counts,dispatch)
  if(hold)return hold
  if(frequency&&(counts.daily>=frequency.daily||counts.weekly>=frequency.weekly))return '配信頻度の上限に達しました'
  return null
}

type BudgetSettings={monthly_limit:number|null;notification_reserve_percent:number;reason:string;revision:number}
export async function saveBudget(db:DB,actor:Actor,id:string,input:BudgetSettings){
  await lockDispatch(db,actor.tenant_id)
  // A local cap is shared by all channels. Don't let a recruitment-only administrator
  // change a budget that also governs a customer LINE account.
  if(actor.agency&&(await db.query("SELECT 1 FROM channel WHERE store_id=$1 AND disconnected_at IS NULL AND purpose<>'recruitment' LIMIT 1",[id])).rowCount)throw forbidden()
  const {rows:[previous]}=await db.query('SELECT monthly_limit,notification_reserve_percent FROM store WHERE id=$1 AND revision=$2 FOR UPDATE',[id,input.revision])
  if(!previous)throw conflict()
  const {rows:[updated]}=await db.query(`UPDATE store SET monthly_limit=$2,notification_reserve_percent=$3,
    revision=revision+1 WHERE id=$1 AND revision=$4 RETURNING revision`,[id,input.monthly_limit,input.notification_reserve_percent,input.revision])
  if(!updated)throw conflict()
  await audit(db,actor.tenant_id,id,actor.id,'automation.budget',id,input.reason,
    {previous,monthly_limit:input.monthly_limit,notification_reserve_percent:input.notification_reserve_percent})
  return updated
}

async function sources(db:DB,id:string,actor:Actor){
  const {rows}=await db.query<{id:string;purpose:string;generation:number}>(
    'SELECT id,purpose,generation FROM channel WHERE store_id=$1 AND disconnected_at IS NULL ORDER BY id',[id])
  const visible=rows.filter(row=>!actor.agency||row.purpose==='recruitment')
  return {visible,editable:visible.length===rows.length}
}

// Fetch LINE data outside the database transaction. Never include credentials in
// the result. Re-check membership, channel generation and store access before display.
export async function readQuotas(db:DB,id:string,actor:Actor,cfg:Config){
  const {visible}=await sources(db,id,actor)
  const channels=[]
  for(const row of visible){
    const c=await channel(db,row.id)
    channels.push({id:row.id,generation:row.generation,read:async(api:LineAPI)=>{
      if(!cfg.external||!c.checks.token_verified)return null
      try{return await api.quota(channelCredentials(cfg,c))}catch{return null}
    }})
  }
  return channels
}

export async function budgetView(db:DB,actor:Actor,location:Location&{revision:number},
  results:{id:string;generation:number;quota:LineQuota|null}[]){
  const {visible,editable}=await sources(db,location.id,actor)
  let monthly=0
  const channels=[]
  for(const row of visible){
    const c=await channel(db,row.id)
    const quota=results.find(r=>r.id===row.id&&r.generation===c.generation)?.quota??null
    const counts=await usage(db,location,null,undefined,row.id)
    monthly=counts.monthly
    channels.push({label:c.label,basic_id:c.basic_id,available:!!quota,...budgetSummary(location,counts,quota)})
  }
  if(!channels.length)monthly=(await usage(db,location,null)).monthly
  return {revision:location.revision,store_id:location.id,monthly_limit:location.monthly_limit,
    notification_reserve_percent:location.notification_reserve_percent,store_used:monthly,
    channels,editable,checked_at:new Date()}
}
