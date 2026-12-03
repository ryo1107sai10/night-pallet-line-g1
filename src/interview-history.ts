import {z} from 'zod'
import {audit,uuid,type Actor,type DB} from './core.js'

export const interviewHistoryQuery=z.strictObject({
  booking:uuid.optional(),slot:uuid.optional(),
  before:z.string().regex(/^[1-9]\d{0,17}$/).optional(),
}).refine(q=>!(q.booking&&q.slot),'予約または枠を選んでください。')
export type InterviewSnapshot={slot_id:string;starts_at:Date|string;ends_at:Date|string;status:string;host_id?:string|null;host_name?:string|null}
export const interviewSnapshot=(slot:{id?:string;slot_id?:string;starts_at:Date;ends_at:Date;host_id?:string|null;host_name?:string|null},status:string):InterviewSnapshot=>({
  slot_id:slot.slot_id??slot.id!,starts_at:slot.starts_at,ends_at:slot.ends_at,status,...(slot.host_id!==undefined?{host_id:slot.host_id,host_name:slot.host_name??null}:{}),
})
type HistoryOperation='interview.confirm'|'interview.reschedule'|'interview.cancel'|'interview.completed'|'interview.slot.create'|'interview.slot.visibility'
const bookingOps=['interview.confirm','interview.reschedule','interview.cancel','interview.completed']
const slotOps=['interview.slot.create','interview.slot.visibility']
type Source='staff'|'applicant_line'|'applicant_web'|'system'
export async function recordInterviewHistory(db:DB,identity:{tenant_id:string;store_id:string},event:{
  operation:HistoryOperation;object_id:string;source:Source;actor?:Actor;reason?:string|null;
  before:InterviewSnapshot|null;after:InterviewSnapshot|null;details?:object
}){
  // The normal audit table is append-only for the application's database role.
  // Snapshot the actual login account (including supervisor identity, not the
  // tenant's synthetic platform actor) and both states in the same transaction.
  const {actor,before,after}=event
  await audit(db,identity.tenant_id,identity.store_id,actor?.id??null,event.operation,event.object_id,event.reason??null,{
    ...event.details,source:event.source,
    ...(actor?{operator:{email:actor.email,role:actor.platform?'platform':actor.role}}:{}),
    before,after,
  })
}
type LegacySlot={slot_id:string;starts_at:Date;ends_at:Date}
type AuditRow={id:string;occurred_at:Date;operation:HistoryOperation;reason:string|null;object_id:string;actor_id:string|null;
  email:string|null;platform_actor:boolean|null;applicant_name:string|null;guest:boolean|null;channel_label:string|null;
  details:{source?:Source;operator?:{email:string;role:string};before?:InterviewSnapshot|null;after?:InterviewSnapshot|null;published?:boolean;platform_staff_id?:string};
  prior_slot:LegacySlot|null;next_slot:LegacySlot|null}
const legacySnapshot=(slot:LegacySlot|null,status:string):InterviewSnapshot|null=>slot?{...slot,status}:null
export async function interviewHistory(db:DB,store:string,query:z.infer<typeof interviewHistoryQuery>){
  const {rows}=await db.query<AuditRow>(`WITH page AS (
    SELECT id,occurred_at,operation,reason,object_id,actor_id,details FROM audit
    WHERE store_id=$1 AND operation=ANY($2::text[])
      AND ($3::uuid IS NULL OR (object_id=$3 AND operation=ANY($4::text[])))
      AND ($5::uuid IS NULL OR (object_id=$5 AND operation=ANY($6::text[])) OR
        (operation=ANY($4::text[]) AND (details->>'slot'=$5::text OR details->>'previous_slot'=$5::text
          OR details->'before'->>'slot_id'=$5::text OR details->'after'->>'slot_id'=$5::text)))
      AND ($7::bigint IS NULL OR id<$7)
    ORDER BY id DESC LIMIT 51
  ) SELECT p.id::text,p.occurred_at,p.operation,p.reason,p.object_id,p.actor_id,p.details,
    f.email,f.platform_actor,b.applicant_name,b.guest_email_box IS NOT NULL AS guest,c.label AS channel_label,
    CASE WHEN prior.id IS NOT NULL THEN json_build_object('slot_id',prior.id,'starts_at',prior.starts_at,'ends_at',prior.ends_at) END AS prior_slot,
    CASE WHEN next.id IS NOT NULL THEN json_build_object('slot_id',next.id,'starts_at',next.starts_at,'ends_at',next.ends_at) END AS next_slot
  FROM page p
  LEFT JOIN staff f ON f.id=p.actor_id
  LEFT JOIN interview_booking b ON b.store_id=$1 AND b.id=p.object_id AND p.operation=ANY($4::text[])
  LEFT JOIN interview_slot prior ON prior.store_id=$1 AND prior.id::text=p.details->>'previous_slot'
  LEFT JOIN interview_slot next ON next.store_id=$1 AND (
    (p.operation=ANY($6::text[]) AND next.id=p.object_id) OR
    (p.operation=ANY($4::text[]) AND next.id::text=p.details->>'slot'))
  LEFT JOIN channel c ON c.id=COALESCE(b.channel_id,next.channel_id)
  ORDER BY p.id::bigint DESC`,[store,[...bookingOps,...slotOps],query.booking??null,bookingOps,query.slot??null,slotOps,query.before??null])
  const items=rows.slice(0,50).map(row=>{
    const d=row.details
    const source=d.source??(row.actor_id?'staff':row.guest?'applicant_web':'applicant_line')
    let prior=d.before??null,next=d.after??null
    // Older logs stored slot IDs, not full snapshots. Recover dates from
    // those immutable slot records; never invent a missing reason or actor.
    if(!('before' in d)&&['interview.reschedule','interview.cancel'].includes(row.operation))prior=legacySnapshot(row.prior_slot,'confirmed')
    if(!('after' in d)){
      if(bookingOps.includes(row.operation))next=legacySnapshot(row.next_slot,row.operation==='interview.cancel'?'cancelled':'confirmed')
      else if(typeof d.published==='boolean')next=legacySnapshot(row.next_slot,d.published?'published':'unpublished')
    }
    return {id:row.id,occurred_at:row.occurred_at,operation:row.operation,reason:row.reason,
      source,operator:source==='staff'?(d.operator?.email??(row.platform_actor||d.platform_staff_id?'監督者（旧仕様・個別記録なし）':row.email??'担当者不明')):null,
      operator_role:source==='staff'?(d.operator?.role??(row.platform_actor?'platform':null)):null,
      applicant_name:row.applicant_name,channel_label:row.channel_label,before:prior,after:next}
  })
  return {items,next:rows.length>50?items.at(-1)!.id:null}
}
