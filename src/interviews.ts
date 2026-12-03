import type pg from 'pg'
import { z } from 'zod'
import {
  audit, conflict, digest, email, Fault, keyed, missing, newId, once, opaque, revision, route, scope, seal, text, token, tx, unseal, uuid,
  type Actor, type Config, type DB, type Route,
} from './core.js'
import { channel } from './line.js'
import { lockDispatch } from './dispatch-lock.js'
import { requireFeature, storeFeatures } from './store-features.js'
import { ensureRecruitmentCase, type WorkflowSubject } from './forms.js'
import { refreshMenu } from './rich-menus.js'
import { onInterviewReleased, scheduleInterviewNotices, setWaitlist } from './interview-notices.js'
import { issueManageInterviewLink } from './interview-link.js'
import { emitApplicantEvent } from './applicant-events.js'
import { applyApplicantTagRules } from './applicant-tags.js'
import { hostsFor, queueGoogleSync, requireHost } from './interview-hosts.js'
import { fitsHours, interval, localTime, deriveInterviewHours, scheduleDateTime, schedulePosition } from '../public/interview/hours.mjs'
import { weeklyBounds,weeklyPosition,windowsForDay,type WeeklySchedule } from '../public/interview/weekly-hours.mjs'
import {interviewSnapshot,recordInterviewHistory} from './interview-history.js'
import { holidayCatalog, japaneseHolidayStatus,type HolidayStatus } from './japan-holidays.js'
import { localInstant } from '../public/studio/engine.mjs'
import { calendarRecord, managedCalendarRecord, googleBusy, isGoogleAvailabilityFailure, localBlocks, overlaps, requireFree, type InterviewGoogle } from './interview-availability.js'

export const interviewSlotInput=z.strictObject({
  channel:uuid,starts_at:z.iso.datetime({offset:true}),ends_at:z.iso.datetime({offset:true}),
  method:z.literal('onsite').default('onsite'),instructions:text(800),published:z.boolean(),
  host_id:uuid.nullable().optional(),
})
const gridMinute=z.int().min(0).max(2880).refine(value=>value%interval===0)
const openingMinute=gridMinute.refine(value=>value<1440)
const buffer=z.int().min(0).max(120).refine(value=>value%interval===0)
const businessInput=z.strictObject({open:openingMinute,close:gridMinute,before:buffer.default(60),after:buffer.default(60)})
  .refine(value=>value.close>value.open&&value.close<=value.open+1440,{path:['close'],message:'閉店時間を開店後24時間以内で指定してください。'})
const windowsInput=z.array(z.strictObject({start:gridMinute,end:gridMinute}).refine(w=>w.start<w.end&&w.end-w.start<=1440)).max(6)
  .transform(w=>w.sort((a,b)=>a.start-b.start))
  .refine(w=>w.every((r,i)=>i===0||r.start>=w[i-1].end),{message:'同じ日の時間帯が重なっています。'})
const weeklyInput=z.strictObject({days:z.array(windowsInput).length(7),
  holiday:z.strictObject({mode:z.enum(['normal','closed','custom']),windows:windowsInput}).refine(h=>h.mode!=='custom'||h.windows.length>0),
  breaks:windowsInput}).refine(s=>s.days.every((ranges,day)=>ranges.every(r=>
    s.days[(day+1)%7].every(n=>r.end<=n.start+1440||r.start>=n.end+1440))),
    {message:'深夜の時間帯が翌曜日の受付時間と重なっています。'})
const hoursCommon={revision,holidays_closed:z.boolean().optional()}
export const interviewHours=z.union([
  z.strictObject({revision,mode:z.literal('weekly'),schedule:weeklyInput,business:businessInput.optional()}),
  z.strictObject({...hoursCommon,mode:z.literal('business'),business:businessInput}),
  z.strictObject({...hoursCommon,mode:z.literal('manual').optional(),start:openingMinute,end:gridMinute,business:businessInput.optional()})
    .refine(value=>value.start<value.end&&value.end<=value.start+1440,{path:['end'],message:'受付終了は受付開始から24時間以内にしてください。'})
])
export const interviewVisibility=z.strictObject({revision,published:z.boolean(),reason:text(200)})
const dateInput=z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
export const interviewBatchInput=z.strictObject({
  channel:uuid,first_day:dateInput,last_day:dateInput,
  weekdays:z.array(z.int().min(0).max(6)).min(1).max(7).transform(days=>[...new Set(days)].sort()),
  start:gridMinute,end:gridMinute,minutes:z.int().min(30).max(180).refine(value=>value%interval===0),
  instructions:text(800),host_id:uuid.nullable().default(null),repeat_forever:z.boolean().default(false),use_weekly_schedule:z.boolean().default(false),
}).refine(input=>input.end-input.start>=input.minutes&&input.end-input.start<=1440,{
  path:['end'],message:'終了時刻までに面談1枠分の時間を確保してください。',
})
export const interviewBatchPublish=z.strictObject({
  selection:interviewBatchInput,preview:z.string().regex(/^[a-f0-9]{64}$/),
})
export const stopInterviewRecurrenceInput=z.strictObject({revision})
export const interviewDates=z.strictObject({start:dateInput.optional()})
export const staffInterviewDates=z.strictObject({week:z.union([z.literal('current'),dateInput]).optional(),focus_slot:uuid.optional()})
export const interviewCreate=z.strictObject({slot:uuid,name:text(80)})
export const guestInterviewCreate=interviewCreate.extend({email:email})
export const interviewChange=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('reschedule'),revision,slot:uuid}),
  z.strictObject({action:z.literal('cancel'),revision}),
])
export const staffInterviewChange=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('reschedule'),revision,slot:uuid,reason:text(200),applicant_notified:z.literal(true)}),
  z.strictObject({action:z.literal('cancel'),revision,reason:text(200),applicant_notified:z.literal(true)}),
])
export type Applicant = {tenant_id:string;store_id:string;channel_id:string;applicant_key:string;guest?:true;
  link_token_hash?:string|null}
export const recruitmentSubject=(a:Applicant):WorkflowSubject=>({...a,purpose:'recruitment',subject:a.applicant_key})
type Booking = {id:string;slot_id:string;status:'confirmed'|'cancelled'|'completed';revision:number;applicant_name:string;
  starts_at:Date;ends_at:Date;method:'onsite'|'online';instructions:string;host_id:string|null;host_name:string|null}
type Hours={start:number;end:number;revision:number}
type BusinessHours={mode:'manual'|'business';open:number|null;close:number|null;before:number;after:number}
type Location={name:string;timezone:string;today:string;civil_today:string;hours:Hours;business_hours:BusinessHours;holidays_closed:boolean;weekly_schedule:WeeklySchedule|null;holidayStatus?:(date:string)=>HolidayStatus;holidayRevision?:number}
type Range = {starts_at:Date;ends_at:Date;method:'onsite'|'online';published:boolean;id:string;revision:number;host_id:string|null}
type SlotInterval = Pick<Range,'starts_at'|'ends_at'>
type BatchInput = Omit<z.infer<typeof interviewBatchInput>,'use_weekly_schedule'>&{use_weekly_schedule?:boolean}
const day=86400000
const addDays=(value:string,days:number)=>new Date(Date.parse(value+'T00:00:00Z')+days*day).toISOString().slice(0,10)
const horizonDays=30
const initialDays=7
type RecurringRule={channel_id:string;store_id:string;tenant_id:string;host_id:string|null;first_day:string;next_day:string;weekdays:number[];start_minute:number;end_minute:number;minutes:number;instructions:string;enabled:boolean;revision:number;last_status:string;holiday_catalog_revision:number;use_weekly_schedule:boolean;reception_holiday_version:number}
const civilSlotDates=(location:Location,slot:SlotInterval)=>{
  const first=localTime(slot.starts_at,location.timezone).date
  const last=localTime(new Date(+slot.ends_at-1),location.timezone).date
  return first===last?[first]:[first,last]
}
// Reception day is also the date shown on the booking calendar (25:00 = next day 01:00).
const receptionDay=(location:Location,slot:SlotInterval)=>
  slotPosition(location,slot.starts_at,slot.ends_at)?.date??localTime(slot.starts_at,location.timezone).date
const holidayFor=async(db:DB,location:Location,slot:SlotInterval)=>{
  if(location.weekly_schedule?.holiday.mode==='custom'){
    // If the official catalog lacks coverage, never assume normal reception hours.
    const first=localTime(slot.starts_at,location.timezone).date
    if([first,addDays(first,-1)].some(date=>location.holidayStatus?.(date)==='holiday_unavailable'))return 'holiday_unavailable'
  }
  if(!location.holidays_closed)return null
  return japaneseHolidayStatus(receptionDay(location,slot),db)
}
async function holidayStatuses(db:DB,location:Location,slots:SlotInterval[]){
  if(!slots.length)return (_slot:SlotInterval)=>null
  if(!location.holidays_closed)return (slot:SlotInterval)=>{
    const first=localTime(slot.starts_at,location.timezone).date
    return location.weekly_schedule?.holiday.mode==='custom'&&[first,addDays(first,-1)].some(date=>location.holidayStatus?.(date)==='holiday_unavailable')?'holiday_unavailable':null
  }
  const catalog=await holidayCatalog(db)
  return (slot:SlotInterval)=>catalog.status(receptionDay(location,slot))
}

const taken=()=>new Fault(409,'INTERVIEW_SLOT_TAKEN','この枠は予約できなくなりました。空き枠を選び直してください。')
const unauthorized=()=>new Fault(401,'INTERVIEW_SESSION','LINEで本人確認を行ってください。')
const guestUnauthorized=()=>new Fault(401,'INTERVIEW_SESSION','予約ページを開き直してください。')

async function recruitmentConnection(db:DB,id:string) {
  const c=await channel(db,id)
  if (c.disconnected_at || c.purpose==='customer') throw missing()
  return c
}

export async function startGuestInterviewSession(db:DB,cfg:Config,connection:string) {
  const target=await route(db,connection)
  await scope(db,target.tenant_id,target.store_id)
  const c=await recruitmentConnection(db,target.id)
  await requireFeature(db,c.store_id,'guest_interviews_enabled')
  const raw=token()
  const maxAge=30*86400
  await db.query(`INSERT INTO interview_session
    (token_hash,tenant_id,store_id,channel_id,generation,applicant_key,expires_at,audience)
    VALUES($1,$2,$3,$4,$5,$6,now()+$7*interval '1 second','guest')`,
    [digest(raw),c.tenant_id,c.store_id,c.id,c.generation,keyed(cfg,'guest-interview:'+c.id+':'+raw),maxAge])
  await db.query("DELETE FROM interview_session WHERE channel_id=$1 AND audience='guest' AND expires_at<=now()",[c.id])
  const secure=cfg.external?'; Secure':''
  return `night_guest_interview=${c.id}.${raw}; Path=/api/v1/guest-interview/${c.id}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`
}

export async function interviewApplicant(db:DB,credential:string|undefined,write=false,guestConnection?:string,allowEnded=false) {
  const [channelId,key,extra]=(credential??'').split('.')
  const invalid=guestConnection?guestUnauthorized:unauthorized
  if (extra!==undefined || !uuid.safeParse(channelId).success || !opaque.safeParse(key).success ||
    (guestConnection&&guestConnection!==channelId)) throw invalid()
  const target=await route(db,channelId)
  await scope(db,target.tenant_id,target.store_id)
  if (write) await lockDispatch(db,target.tenant_id)
  const {rows:[applicant]}=await db.query<Applicant>(`SELECT s.tenant_id,s.store_id,s.channel_id,s.applicant_key,s.link_token_hash
    FROM interview_session s JOIN channel c ON c.id=s.channel_id AND (s.audience='guest' OR c.generation=s.generation)
    WHERE s.token_hash=$1 AND s.channel_id=$2 AND s.audience=ANY($3) AND s.expires_at>now()
      AND c.disconnected_at IS NULL AND c.purpose<>'customer' AND (s.audience='guest' OR NOT c.stopped)
      AND (s.audience='guest' OR $4::boolean OR EXISTS(SELECT 1 FROM interview_link_token t WHERE t.token_hash=s.link_token_hash
        AND t.channel_id=s.channel_id AND t.applicant_key=s.applicant_key AND t.generation=s.generation
        AND t.revoked_at IS NULL AND t.used_at IS NULL AND t.expires_at>now()))`,
    [digest(key),channelId,guestConnection?['guest']:['token'],allowEnded])
  if (!applicant) throw invalid()
  return guestConnection?{...applicant,guest:true as const}:applicant
}

export async function interviewAccess(db:DB,actor:Actor,store:string) {
  if (!['admin','manager','recruiter'].includes(actor.role)) throw new Fault(403,'FORBIDDEN','採用担当の権限が必要です。')
  await scope(db,actor.tenant_id,store)
  const allowed=await db.query(`SELECT 1 FROM store WHERE id=$1 AND ($2='admin' OR EXISTS
    (SELECT 1 FROM store_grant WHERE store_id=$1 AND staff_id=$3))`,[store,actor.role,actor.id])
  if (!allowed.rowCount) throw missing()
}

async function locationFor(db:DB,id:string) {
  const {rows:[location]}=await db.query<Location>(`SELECT name,timezone,(now() AT TIME ZONE timezone)::date::text AS today,interview_holidays_closed AS holidays_closed,
    interview_weekly_schedule AS weekly_schedule,
    json_build_object('start',interview_open_minute,'end',interview_close_minute,'revision',interview_hours_revision) AS hours,
    json_build_object('mode',interview_hours_mode,'open',business_open_minute,'close',business_close_minute,
      'before',interview_before_open,'after',interview_after_close) AS business_hours
    FROM store WHERE id=$1`,[id])
  if(!location)throw missing()
  location.civil_today=location.today
  if(location.weekly_schedule){
    const schedule=location.weekly_schedule
    location.hours={...location.hours,...weeklyBounds(schedule,location.hours)}
    if(schedule.holiday.mode==='custom'){const catalog=await holidayCatalog(db);location.holidayStatus=catalog.status;location.holidayRevision=catalog.revision}
    const now=new Date(),civil=localTime(now,location.timezone)
    const yesterday=addDays(civil.date,-1)
    const prior=windowsForDay(schedule,yesterday,isHoliday(location,yesterday))
    // Retain the previous reception date when an overnight window is still in progress.
    if(prior.some(w=>w.end>civil.minutes+1440))location.today=yesterday
  }else location.today=schedulePosition(new Date(),location.timezone,location.hours).date
  return location
}

export async function saveInterviewHours(db:DB,actor:Actor,store:string,input:z.infer<typeof interviewHours>) {
  await lockDispatch(db,actor.tenant_id)
  await requireFeature(db,store,'interviews_enabled')
  if(input.mode==='weekly'){
    const schedule=input.schedule
    const {rows:[saved]}=await db.query<Hours>(`UPDATE store SET interview_weekly_schedule=$2,
      interview_holidays_closed=$3,interview_hours_revision=interview_hours_revision+1,
      business_open_minute=COALESCE($5,business_open_minute),business_close_minute=COALESCE($6,business_close_minute),
      interview_before_open=COALESCE($7,interview_before_open),interview_after_close=COALESCE($8,interview_after_close)
      WHERE id=$1 AND interview_hours_revision=$4
      RETURNING interview_open_minute AS start,interview_close_minute AS end,interview_hours_revision AS revision`,
      [store,JSON.stringify(schedule),schedule.holiday.mode==='closed',input.revision,input.business?.open??null,input.business?.close??null,input.business?.before??null,input.business?.after??null])
    if(!saved)throw conflict()
    // Rules explicitly using the weekly schedule recheck the remaining horizon
    // after a settings edit. Existing reservations and published slot records stay intact.
    const current=await locationFor(db,store)
    await db.query(`UPDATE interview_recurring_rule SET next_day=GREATEST(first_day,$2::date),
      revision=revision+1,next_attempt=clock_timestamp() WHERE store_id=$1 AND enabled AND use_weekly_schedule`,[store,current.today])
    await audit(db,actor.tenant_id,store,actor.id,'interview.hours',store,null,{mode:'weekly',schedule})
    return {...saved,...weeklyBounds(schedule,saved)}
  }
  const mode=input.mode==='business'?'business':'manual'
  const effective=input.mode==='business'?deriveInterviewHours(input.business):{start:input.start,end:input.end}
  const business=input.business
  const {rows:[saved]}=await db.query<Hours>(`UPDATE store SET interview_weekly_schedule=NULL,interview_open_minute=$2,interview_close_minute=$3,
    interview_holidays_closed=COALESCE($5,interview_holidays_closed),interview_hours_mode=$6,
    business_open_minute=COALESCE($7,business_open_minute),business_close_minute=COALESCE($8,business_close_minute),
    interview_before_open=COALESCE($9,interview_before_open),interview_after_close=COALESCE($10,interview_after_close),
    interview_hours_revision=interview_hours_revision+1 WHERE id=$1 AND interview_hours_revision=$4
    RETURNING interview_open_minute AS start,interview_close_minute AS end,interview_hours_revision AS revision`,
    [store,effective.start,effective.end,input.revision,input.holidays_closed??null,mode,business?.open??null,business?.close??null,business?.before??null,business?.after??null])
  if (!saved) throw conflict()
  await audit(db,actor.tenant_id,store,actor.id,'interview.hours',store,null,{start:saved.start,end:saved.end,mode,...(business?{business}:{}),...(input.holidays_closed===undefined?{}:{holidays_closed:input.holidays_closed})})
  return saved
}

const isHoliday=(location:Location,date:string)=>location.holidayStatus?.(date)==='holiday'
function slotPosition(location:Location,start:Date,end:Date){
  if(location.weekly_schedule)return weeklyPosition(start,end,location.timezone,location.weekly_schedule,date=>isHoliday(location,date))
  return fitsHours(start,end,location.timezone,location.hours)?schedulePosition(start,location.timezone,location.hours):null
}
function assertSlotHours(location:Location,start:Date,end:Date) {
  if (!slotPosition(location,start,end))throw new Fault(422,'INTERVIEW_HOURS','曜日別の受付時間内（休憩時間を除く）の30分刻みで選択してください。')
}

async function assertNotHoliday(db:DB,location:Location,start:Date,end:Date){
  const status=await holidayFor(db,location,{starts_at:start,ends_at:end})
  if(status)throw new Fault(422,'INTERVIEW_HOLIDAY',status==='holiday'?'祝日は面談受付不可に設定されています。':'祝日情報を確認できません。受付できる日を選び直してください。')
}

export async function stopInterviewRecurrence(db:DB,actor:Actor,store:string,channelId:string,rev:number){
  await lockDispatch(db,actor.tenant_id)
  const changed=await db.query(`UPDATE interview_recurring_rule SET enabled=false,revision=revision+1
    WHERE store_id=$1 AND channel_id=$2 AND revision=$3 AND enabled`,[store,channelId,rev])
  if(!changed.rowCount)throw conflict()
  await audit(db,actor.tenant_id,store,actor.id,'interview.recurring.stop',channelId)
  return {stopped:true}
}

const mondayOf=(date:string)=>addDays(date,-((new Date(date+'T00:00:00Z').getUTCDay()+6)%7))
const staffSlotPosition=(location:Location,slot:SlotInterval)=>slotPosition(location,slot.starts_at,slot.ends_at)??localTime(slot.starts_at,location.timezone)
export async function staffInterviewOverview(db:DB,store:string,cfg:Config,google?:InterviewGoogle,query:z.infer<typeof staffInterviewDates>={}) {
  const location=await locationFor(db,store)
  const earliest=mondayOf(addDays(location.today,-90)),latest=mondayOf(addDays(location.today,90))
  let weekStart:string|null=null
  if(query.week||query.focus_slot){
    let requested=query.week&&query.week!=='current'?query.week:location.today
    if(query.focus_slot){
      const {rows:[focus]}=await db.query<SlotInterval>('SELECT starts_at,ends_at FROM interview_slot WHERE id=$1 AND store_id=$2',[query.focus_slot,store])
      if(focus)requested=staffSlotPosition(location,focus).date
    }
    const parsed=new Date(requested+'T00:00:00Z')
    if(!Number.isFinite(+parsed)||parsed.toISOString().slice(0,10)!==requested)throw new Fault(422,'INTERVIEW_DATE','有効な週を指定してください。')
    weekStart=mondayOf(requested)
    if(weekStart<earliest||weekStart>latest)throw new Fault(422,'INTERVIEW_DATE','現在から前後90日以内の週を選択してください。')
  }
  const features=await storeFeatures(db,store)
  const hosts=features.interviewers_enabled?await hostsFor(db,store):[]
  const {rows:channels}=await db.query("SELECT id,label FROM channel WHERE store_id=$1 AND disconnected_at IS NULL AND purpose<>'customer' ORDER BY label",[store])
  const {rows:recurring}=await db.query(`SELECT r.channel_id,c.label AS channel_label,r.host_id,r.first_day::text,r.next_day::text,
    r.weekdays,r.start_minute,r.end_minute,r.minutes,r.use_weekly_schedule,r.enabled,r.revision,r.last_status
    FROM interview_recurring_rule r JOIN channel c ON c.id=r.channel_id WHERE r.store_id=$1 AND c.disconnected_at IS NULL ORDER BY c.label`,[store])
  const {rows:rawSlots}=await db.query(`SELECT f.*,c.label AS channel_label,c.disconnected_at AS line_disconnected_at,b.applicant_name,b.id AS booking_id,b.revision AS booking_revision,b.guest_email_box,h.name AS host_name,
    CASE WHEN b.guest_email_box IS NULL THEN b.applicant_key END AS applicant_key,
    a.blocked_at AS applicant_blocked_at,
    CASE WHEN b.arrival_confirmed_revision=b.revision THEN b.arrival_confirmed_at END AS arrival_confirmed_at,
    g.status AS calendar_status,g.last_error AS calendar_error
    FROM interview_slot f JOIN channel c ON c.id=f.channel_id
    LEFT JOIN interview_booking b ON b.slot_id=f.id AND b.status='confirmed'
    LEFT JOIN interview_host h ON h.id=f.host_id LEFT JOIN interview_google_sync g ON g.booking_id=b.id
    LEFT JOIN interview_abuse_control a ON a.channel_id=b.channel_id AND a.applicant_key=b.applicant_key
    WHERE f.store_id=$1 AND (c.disconnected_at IS NULL OR b.id IS NOT NULL) AND (f.method='onsite' OR b.id IS NOT NULL)
      AND (($2::date IS NULL AND f.ends_at>now()-interval '1 day') OR
        ($2::date IS NOT NULL AND f.starts_at>=($2::date::timestamp AT TIME ZONE $3)
        AND f.starts_at<((($2::date+8)::timestamp) AT TIME ZONE $3)))
    ORDER BY f.starts_at LIMIT CASE WHEN $2::date IS NULL THEN 500 ELSE NULL END`,[store,weekStart,location.timezone])
  const slots=weekStart?rawSlots.filter(slot=>{
    const pos=staffSlotPosition(location,slot)
    return pos.date>=weekStart!&&pos.date<addDays(weekStart!,7)
  }):rawSlots
  const holiday=await holidayStatuses(db,location,slots)
  const hostUnavailable=(slot:{host_id:string|null})=>!!slot.host_id&&!hosts.some(host=>host.id===slot.host_id&&host.active)
  const candidates=slots.filter(slot=>!slot.booking_id&&slot.published&&+slot.ends_at>Date.now()&&!holiday(slot)&&!hostUnavailable(slot))
  const candidateIds=new Set(candidates.map(slot=>slot.id))
  const requestedRanges=candidates.map(slot=>({
    starts_at:slot.starts_at,ends_at:slot.ends_at,host_calendar:hosts.find(host=>host.id===slot.host_id)?.calendar_id,
  }))
  // One store-wide free/busy query per displayed week; no event names or other
  // calendar contents are returned. Existing per-interviewer checks are retained.
  let weekRange:SlotInterval|null=null
  if(weekStart){
    const start=localInstant(weekStart+'T00:00',location.timezone)
    const end=localInstant(addDays(weekStart,8)+'T00:00',location.timezone)
    if(start!==null&&end!==null){weekRange={starts_at:new Date(start),ends_at:new Date(end)};if(end>Date.now())requestedRanges.unshift({...weekRange,host_calendar:undefined})}
  }
  const calendar=google&&features.google_calendar_enabled?await busyForSchedule(db,google,store,requestedRanges):new Map<string|null,SlotInterval[]|null>()

  const weekBlocks=weekRange?await localBlocks(db,store,weekRange):[]
  const catalog=await holidayCatalog(db)
  const holiday_data={last_success_at:catalog.last_success_at,last_attempt_at:catalog.last_attempt_at,next_attempt_at:catalog.next_attempt_at,last_change_at:catalog.last_change_at,through_year:catalog.through_year,last_error:catalog.last_error}
  return {channels,hosts,recurring,holiday_data,holidays_closed:location.holidays_closed,interviewers_enabled:features.interviewers_enabled,hours:location.hours,business_hours:location.business_hours,weekly_schedule:location.weekly_schedule,holiday_dates:Object.values(catalog.years).flat().filter(date=>date>=(weekStart?earliest:addDays(location.civil_today,-1))&&date<=(weekStart?addDays(latest,8):addDays(location.civil_today,92))),today:location.today,civil_today:location.civil_today,
    timezone:location.timezone,interviews_enabled:features.interviews_enabled,
    ...(weekStart?{week:{start:weekStart,end:addDays(weekStart,6),earliest,latest,
      google_status:!features.google_calendar_enabled||!requestedRanges.length?'not_required':calendar.get(null)?'verified':'unavailable',
      google_busy:calendar.get(null)??[],local_blocks:weekBlocks}}:{}),
    slots:slots.map(({guest_email_box,...slot})=>({...slot,
      ...(weekStart?{reception_date:staffSlotPosition(location,slot).date,reception_minute:staffSlotPosition(location,slot).minutes}:{}),
      ...(guest_email_box?{guest_email:unseal(cfg,'guest-interview-email:'+slot.booking_id,guest_email_box)}:{}),
      in_hours:!!slotPosition(location,slot.starts_at,slot.ends_at),
      host_unavailable:hostUnavailable(slot),
      holiday_status:holiday(slot),
      google_status:candidateIds.has(slot.id)?calendarSlotStatus(calendar,slot,hosts.find(host=>host.id===slot.host_id)?.calendar_id):null}))}
}

async function busyForSchedule(db:DB,google:InterviewGoogle,store:string,
  slots:(SlotInterval & {host_calendar?:string|null})[]){
  const result=new Map<string|null,SlotInterval[]|null>()
  if(!slots.length)return result
  const range={starts_at:new Date(Math.min(...slots.map(slot=>+slot.starts_at))),ends_at:new Date(Math.max(...slots.map(slot=>+slot.ends_at)))}
  const calendars=[...new Set<string|null>([null,...slots.map(slot=>slot.host_calendar??null)])]
  // The store-wide calendar always applies, even when an individual interviewer has a calendar.
  await Promise.all(calendars.map(async id=>{
    try{result.set(id,await googleBusy(db,google,store,range,id??undefined,true))}
    catch(error){
      if(!isGoogleAvailabilityFailure(error))throw error
      result.set(id,null)
    }
  }))
  return result
}

function calendarSlotStatus(busy:Map<string|null,SlotInterval[]|null>,slot:SlotInterval,hostCalendar?:string|null){
  const ranges=[busy.get(null),hostCalendar?busy.get(hostCalendar):undefined]
  if(ranges.some(range=>range?.some(entry=>overlaps(slot,entry))))return 'google_busy'
  return ranges.includes(null)?'google_unavailable':null
}

function expandInterviewBatch(location:Location,input:BatchInput,allowEmpty=false){
  const first=new Date(input.first_day+'T00:00:00Z'),last=new Date(input.last_day+'T00:00:00Z')
  const dateOK=(date:Date,value:string)=>Number.isFinite(+date)&&date.toISOString().slice(0,10)===value
  if(!dateOK(first,input.first_day)||!dateOK(last,input.last_day)||input.first_day<location.today||
    +last<+first||+last-+first>=14*day||+last>Date.parse(location.today+'T00:00:00Z')+90*day||
    (input.repeat_forever&&+last-+first>=initialDays*day)){
    throw new Fault(422,'INTERVIEW_BATCH_DATE','本日から90日以内で、14日間までの範囲を指定してください。')
  }
  if(!location.weekly_schedule&&!input.use_weekly_schedule&&(input.start<location.hours.start||input.end>location.hours.end)){
    throw new Fault(422,'INTERVIEW_HOURS','店舗の面談受付時間内で指定してください。')
  }
  const slots:SlotInterval[]=[]
  for(let date=+first;date<=+last;date+=day){
    const selected=new Date(date)
    if(!input.weekdays.includes(selected.getUTCDay()))continue
    const civil=selected.toISOString().slice(0,10)
    const configured=location.weekly_schedule?windowsForDay(location.weekly_schedule,civil,isHoliday(location,civil)):[location.hours]
    const windows=input.use_weekly_schedule?configured:configured.map(w=>({start:Math.max(w.start,input.start),end:Math.min(w.end,input.end)}))
    for(const window of windows)for(let start=window.start;start+input.minutes<=window.end;start+=input.minutes){
      const at=localInstant(scheduleDateTime(civil,start),location.timezone)
      if(at===null)continue
      const slot={starts_at:new Date(at),ends_at:new Date(at+input.minutes*60000)}
      const pos=slotPosition(location,slot.starts_at,slot.ends_at)
      if(pos?.date===civil)slots.push(slot)
    }
  }
  slots.sort((a,b)=>+a.starts_at-+b.starts_at)
  // Overlapping overnight/next-day schedules must not publish duplicate times.
  const filtered:SlotInterval[]=[]
  for(const slot of slots)if(!filtered.length||slot.starts_at>=filtered[filtered.length-1].ends_at)filtered.push(slot)
  slots.splice(0,slots.length,...filtered)
  if((!slots.length&&!allowEmpty)||slots.length>(input.repeat_forever?336:200))throw new Fault(422,'INTERVIEW_BATCH_COUNT','対象の曜日と時間を調整してください。通常公開は1〜200枠、終了日なしは7日分ずつ確認します。')
  return slots
}

async function batchConfiguration(db:DB,store:string,input:BatchInput){
  const features=await storeFeatures(db,store)
  if(!features.interviews_enabled)await requireFeature(db,store,'interviews_enabled')
  await recruitmentConnection(db,input.channel)
  const host=input.host_id?await requireHost(db,store,input.host_id):null
  return {location:await locationFor(db,store),hostCalendar:host?.calendar_id??null,
    googleEnabled:features.google_calendar_enabled,
    calendarRevision:features.google_calendar_enabled?JSON.stringify([(await calendarRecord(db,store))?.refresh_box??null,await managedCalendarRecord(db,store)??null]):null}
}

async function checkBatchSlots(db:DB,store:string,cfg:Config,input:BatchInput,slots:SlotInterval[],
  busy:Map<string|null,SlotInterval[]|null>,hostCalendar:string|null,location:Location){
  if(!slots.length)return {slots:[],preview:keyed(cfg,JSON.stringify([store,input,[]]))}
  const holiday=await holidayStatuses(db,location,slots)
  const range={starts_at:slots[0].starts_at,ends_at:slots[slots.length-1].ends_at}
  const blocked=await localBlocks(db,store,range)
  const {rows:existing}=await db.query<SlotInterval & {reserved:boolean;published:boolean}>(`
    SELECT f.starts_at,f.ends_at,f.published,b.id IS NOT NULL AS reserved FROM interview_slot f
    LEFT JOIN interview_booking b ON b.slot_id=f.id AND b.status='confirmed'
    WHERE f.store_id=$1 AND f.starts_at<$3 AND f.ends_at>$2
    AND ($4::uuid IS NULL OR f.host_id IS NULL OR f.host_id=$4)
    AND ((f.published OR $5) AND f.method='onsite' OR b.id IS NOT NULL)`,
  [store,range.starts_at,range.ends_at,input.host_id,input.repeat_forever])
  const evaluated=slots.map(slot=>{
    const matches=existing.filter(entry=>overlaps(slot,entry))
    const reason=+slot.starts_at<=Date.now()?'past':holiday(slot)??(matches.some(entry=>entry.reserved)?'reserved':
      matches.some(entry=>entry.published)?'published':matches.length?'unpublished':blocked.some(entry=>overlaps(slot,entry))?'blocked':calendarSlotStatus(busy,slot,hostCalendar))
    return {...slot,reason}
  })
  return {slots:evaluated,preview:keyed(cfg,JSON.stringify([store,input,evaluated]))}
}

export async function checkInterviewBatch(db:DB,cfg:Config,store:string,input:BatchInput,google:InterviewGoogle){
  const settings=await batchConfiguration(db,store,input)
  const slots=expandInterviewBatch(settings.location,input)
  const busy=settings.googleEnabled?await busyForSchedule(db,google,store,slots.map(slot=>({...slot,host_calendar:settings.hostCalendar}))):
    new Map<string|null,SlotInterval[]|null>()
  return checkBatchSlots(db,store,cfg,input,slots,busy,settings.hostCalendar,settings.location)
}

async function insertBatchSlots(db:DB,tenant:string,store:string,input:BatchInput,available:SlotInterval[]){
  if(!available.length)return
  await db.query(`INSERT INTO interview_slot(id,tenant_id,store_id,channel_id,starts_at,ends_at,method,instructions,published,host_id)
    SELECT item.id,$1,$2,$3,item.starts_at,item.ends_at,'onsite',$7,true,$8 FROM
    unnest($4::uuid[],$5::timestamptz[],$6::timestamptz[]) AS item(id,starts_at,ends_at)`,
  [tenant,store,input.channel,available.map(()=>newId()),available.map(slot=>slot.starts_at),available.map(slot=>slot.ends_at),input.instructions,input.host_id])
}

export async function publishInterviewBatch(db:DB,cfg:Config,actor:Actor,store:string,key:string,
  request:z.infer<typeof interviewBatchPublish>,google:InterviewGoogle){
  const input=request.selection
  return once(db,cfg,actor,'interview.slot.batch',key,{store,request},async()=>{
    const settings=await batchConfiguration(db,store,input)
    const slots=expandInterviewBatch(settings.location,input)
    const busy=settings.googleEnabled?await busyForSchedule(db,google,store,slots.map(slot=>({...slot,host_calendar:settings.hostCalendar}))):
      new Map<string|null,SlotInterval[]|null>()
    await lockDispatch(db,actor.tenant_id)
    const latest=await batchConfiguration(db,store,input)
    if(latest.googleEnabled!==settings.googleEnabled||latest.hostCalendar!==settings.hostCalendar||
      latest.calendarRevision!==settings.calendarRevision||
      latest.location.timezone!==settings.location.timezone||latest.location.hours.revision!==settings.location.hours.revision||latest.location.holidayRevision!==settings.location.holidayRevision)throw conflict()
    // Record the revision before evaluating the batch so a concurrent official
    // correction is never skipped by a newly created recurring rule.
    const holidayVersion=input.repeat_forever?(await holidayCatalog(db)).revision:0
    const plan=await checkBatchSlots(db,store,cfg,input,slots,busy,settings.hostCalendar,latest.location)
    if(plan.preview!==request.preview)throw new Fault(409,'INTERVIEW_BATCH_CHANGED','空き状況が変わりました。公開前の確認をやり直してください。')
    const available=plan.slots.filter(slot=>slot.reason===null)
    if(!available.length&&!input.repeat_forever)throw new Fault(409,'INTERVIEW_BATCH_EMPTY','公開できる面談枠がありません。')
    if(input.repeat_forever){
      if(plan.slots.some(slot=>slot.reason==='google_unavailable'||slot.reason==='holiday_unavailable'))throw new Fault(503,'INTERVIEW_RECURRENCE_UNAVAILABLE','Googleカレンダーまたは祝日情報を確認できません。自動追加を開始する前に接続をご確認ください。')
      const result=await db.query(`INSERT INTO interview_recurring_rule (channel_id,tenant_id,store_id,host_id,first_day,next_day,weekdays,start_minute,end_minute,minutes,instructions,holiday_catalog_revision,use_weekly_schedule,reception_holiday_version)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,1)
        ON CONFLICT(channel_id) DO UPDATE SET host_id=excluded.host_id,first_day=excluded.first_day,next_day=excluded.next_day,
          weekdays=excluded.weekdays,start_minute=excluded.start_minute,end_minute=excluded.end_minute,minutes=excluded.minutes,instructions=excluded.instructions,
          enabled=true,revision=interview_recurring_rule.revision+1,next_attempt=clock_timestamp(),last_status='ready',
          holiday_catalog_revision=excluded.holiday_catalog_revision,use_weekly_schedule=excluded.use_weekly_schedule,reception_holiday_version=1,holiday_repair_at=clock_timestamp() WHERE NOT interview_recurring_rule.enabled
        RETURNING channel_id`,
      [input.channel,actor.tenant_id,store,input.host_id,input.first_day,addDays(input.last_day,1),input.weekdays,input.start,input.end,input.minutes,input.instructions,holidayVersion,!!input.use_weekly_schedule])
      if(!result.rowCount)throw new Fault(409,'INTERVIEW_RECURRENCE_ACTIVE','この公式LINEの自動追加は設定済みです。条件を変更する場合は現在の自動追加を停止してから登録してください。')
    }
    await insertBatchSlots(db,actor.tenant_id,store,input,available)
    await audit(db,actor.tenant_id,store,actor.id,'interview.slot.batch',input.channel,null,
      {first_day:input.first_day,last_day:input.last_day,published:available.length,skipped:slots.length-available.length,...(input.repeat_forever?{repeat_forever:true}:{})})
    return {published:available.length,skipped:slots.length-available.length,...(input.repeat_forever?{repeat_forever:true}:{})}
  })
}

// Catalog removals can make a previously skipped date bookable again.
// Repair only the corrected dates already passed by the recurring cursor:
// never regenerate unrelated dates or republish manually unpublished slots.
async function repairRecurringHolidays(pool:pg.Pool,cfg:Config,r:Route,google:InterviewGoogle){
  await tx(pool,async db=>{
    await scope(db,r.tenant_id,r.store_id)
    const {rows:[rule]}=await db.query<RecurringRule>(`SELECT *,first_day::text,next_day::text FROM interview_recurring_rule
      WHERE channel_id=$1 AND enabled AND holiday_repair_at<=clock_timestamp()
        AND (reception_holiday_version=0 OR holiday_catalog_revision<(SELECT revision FROM japan_holiday_catalog WHERE singleton))`,[r.id])
    if(!rule)return
    const catalog=await holidayCatalog(db),location=await locationFor(db,r.store_id)
    const {rows:changes}=await db.query<{date:string}>(`SELECT DISTINCT unnest(removed_dates||CASE WHEN $3 THEN added_dates ELSE '{}'::text[] END) AS date
      FROM japan_holiday_change WHERE revision>$1 AND revision<=$2 ORDER BY date`,[rule.holiday_catalog_revision,catalog.revision,location.weekly_schedule?.holiday.mode==='custom'])
    const removed=new Set(location.weekly_schedule?.holiday.mode==='custom'?changes.map(c=>c.date):location.holidays_closed?changes.map(c=>c.date).filter(date=>catalog.status(date)===null):[])
    // Official corrections apply to the affected reception day only.
    // One-time upgrade: revisit the previous business day of a holiday to
    // restore only slots that the old civil-date policy would have skipped.
    const upgrade=new Set<string>()
    if(rule.reception_holiday_version===0&&location.holidays_closed&&
      (rule.use_weekly_schedule?location.hours.end:rule.end_minute)>1440){
      for(const date of Object.values(catalog.years).flat()){
        const before=addDays(date,-1)
        if(catalog.status(before)===null)upgrade.add(before)
      }
    }
    const dates=[...new Set([...removed,...upgrade])]
      .filter(date=>date>=location.today&&date>=rule.first_day&&date<rule.next_day&&date<=addDays(location.today,horizonDays)).sort()
    const lockCurrent=async()=>{
      await lockDispatch(db,r.tenant_id)
      // A later official update or administrative change is handled by the next sweep.
      const check=await db.query(`SELECT 1 FROM interview_recurring_rule WHERE channel_id=$1 AND revision=$2 AND next_day=$3
        AND holiday_catalog_revision=$4 AND reception_holiday_version=$5 AND enabled AND holiday_repair_at<=clock_timestamp() FOR UPDATE`,
      [r.id,rule.revision,rule.next_day,rule.holiday_catalog_revision,rule.reception_holiday_version])
      return !!check.rowCount&&(await holidayCatalog(db)).revision===catalog.revision
    }
    const finish=async(delay:number,advance:boolean)=>{
      await db.query(`UPDATE interview_recurring_rule SET holiday_catalog_revision=$2,holiday_repair_at=clock_timestamp()+$3*interval '1 minute',
        reception_holiday_version=CASE WHEN $4 THEN 1 ELSE reception_holiday_version END
        WHERE channel_id=$1`,[r.id,advance?catalog.revision:rule.holiday_catalog_revision,delay,advance])
    }
    if(!dates.length){if(await lockCurrent())await finish(0,true);return}
    const input:BatchInput={channel:r.id,host_id:rule.host_id,first_day:dates[0],last_day:dates.at(-1)!,weekdays:rule.weekdays,
      start:rule.start_minute,end:rule.end_minute,minutes:rule.minutes,instructions:rule.instructions,repeat_forever:true,use_weekly_schedule:rule.use_weekly_schedule}
    let settings:Awaited<ReturnType<typeof batchConfiguration>>,slots:SlotInterval[]
    try{
      settings=await batchConfiguration(db,r.store_id,input)
      slots=dates.flatMap(date=>expandInterviewBatch(settings.location,{...input,first_day:date,last_day:date},true)).filter(slot=>{
        const date=receptionDay(settings.location,slot)
        return removed.has(date)||(upgrade.has(date)&&civilSlotDates(settings.location,slot).some(d=>catalog.status(d)==='holiday'))
      })
    }catch(error){
      if(!(error instanceof Fault))throw error
      if(await lockCurrent())await finish(60,false)
      return
    }
    const busy=settings.googleEnabled?await busyForSchedule(db,google,r.store_id,slots.map(slot=>({...slot,host_calendar:settings.hostCalendar}))):
      new Map<string|null,SlotInterval[]|null>()
    if(!await lockCurrent())return
    let latest:Awaited<ReturnType<typeof batchConfiguration>>
    try{latest=await batchConfiguration(db,r.store_id,input)}
    catch(error){if(!(error instanceof Fault))throw error;await finish(60,false);return}
    if(latest.googleEnabled!==settings.googleEnabled||latest.hostCalendar!==settings.hostCalendar||latest.calendarRevision!==settings.calendarRevision||
      latest.location.timezone!==settings.location.timezone||latest.location.hours.revision!==settings.location.hours.revision||latest.location.holidayRevision!==settings.location.holidayRevision||
      latest.location.today!==settings.location.today){await finish(5,false);return}
    const plan=await checkBatchSlots(db,r.store_id,cfg,input,slots,busy,latest.hostCalendar,latest.location)
    if(plan.slots.some(slot=>slot.reason==='google_unavailable'||slot.reason==='holiday_unavailable')){await finish(5,false);return}
    const available=plan.slots.filter(slot=>slot.reason===null)
    await insertBatchSlots(db,r.tenant_id,r.store_id,input,available)
    await finish(0,true)
    if(available.length)await audit(db,r.tenant_id,r.store_id,null,'interview.recurring.holiday_repair',r.id,null,
      {dates,published:available.length,holiday_catalog_revision:catalog.revision})
  })
}

// Existing scheduled sweeps extend only opted-in rules. A cursor prevents
// re-creating manually unpublished slots or making a duplicate after a retry.
export async function maintainInterviewRecurrence(pool:pg.Pool,cfg:Config,r:Route,google:InterviewGoogle){
  try{await repairRecurringHolidays(pool,cfg,r,google)}catch(error){console.warn(JSON.stringify({event:'interview_holiday_repair_failed',error:error instanceof Error?error.name:'unknown'}))}
  try{
    await tx(pool,async db=>{
      await scope(db,r.tenant_id,r.store_id)
      const {rows:[rule]}=await db.query<RecurringRule>(`SELECT *,first_day::text,next_day::text FROM interview_recurring_rule
        WHERE channel_id=$1 AND enabled AND next_attempt<=clock_timestamp()`,[r.id])
      if(!rule)return
      const location=await locationFor(db,r.store_id)
      const through=addDays(location.today,horizonDays)
      const first=[rule.next_day,location.today].sort().at(-1)!
      const update=async(status:string,delayMinutes:number,nextDay=rule.next_day)=>{
        await db.query(`UPDATE interview_recurring_rule SET next_day=$4,last_status=$5,next_attempt=clock_timestamp()+$6*interval '1 minute'
          WHERE channel_id=$1 AND revision=$2 AND next_day=$3 AND enabled`,
        [r.id,rule.revision,rule.next_day,nextDay,status,delayMinutes])
      }
      // Recheck pending cursor and settings under the same tenant lock as
      // staff publication and applicant bookings, after external API work.
      const lockCurrent=async()=>{
        await lockDispatch(db,r.tenant_id)
        return !!(await db.query(`SELECT 1 FROM interview_recurring_rule
          WHERE channel_id=$1 AND revision=$2 AND next_day=$3 AND enabled AND next_attempt<=clock_timestamp() FOR UPDATE`,
        [r.id,rule.revision,rule.next_day])).rowCount
      }
      if(first>through){
        if(await lockCurrent())await update('ready',60)
        return
      }
      const last=[addDays(first,initialDays-1),through].sort()[0]
      const input:BatchInput={channel:r.id,host_id:rule.host_id,first_day:first,last_day:last,weekdays:rule.weekdays,
        start:rule.start_minute,end:rule.end_minute,minutes:rule.minutes,instructions:rule.instructions,repeat_forever:true,use_weekly_schedule:rule.use_weekly_schedule}
      let settings:Awaited<ReturnType<typeof batchConfiguration>>,slots:SlotInterval[]
      try{
        settings=await batchConfiguration(db,r.store_id,input)
        slots=expandInterviewBatch(settings.location,input,true)
      }catch(error){
        if(!(error instanceof Fault))throw error
        if(await lockCurrent())await update('settings_changed',60)
        return
      }
      const busy=settings.googleEnabled?await busyForSchedule(db,google,r.store_id,slots.map(slot=>({...slot,host_calendar:settings.hostCalendar}))):
        new Map<string|null,SlotInterval[]|null>()
      if(!await lockCurrent())return
      let latest:Awaited<ReturnType<typeof batchConfiguration>>
      try{latest=await batchConfiguration(db,r.store_id,input)}catch(error){
        if(!(error instanceof Fault))throw error
        await update('settings_changed',60);return
      }
      if(latest.googleEnabled!==settings.googleEnabled||latest.hostCalendar!==settings.hostCalendar||
        latest.calendarRevision!==settings.calendarRevision||latest.location.timezone!==settings.location.timezone||
        latest.location.hours.revision!==settings.location.hours.revision||latest.location.holidayRevision!==settings.location.holidayRevision||latest.location.today!==settings.location.today){
        await update('settings_changed',5);return
      }
      const plan=await checkBatchSlots(db,r.store_id,cfg,input,slots,busy,latest.hostCalendar,latest.location)
      if(plan.slots.some(slot=>slot.reason==='holiday_unavailable')){await update('holiday_unavailable',60);return}
      if(plan.slots.some(slot=>slot.reason==='google_unavailable')){await update('google_unavailable',5);return}
      const available=plan.slots.filter(slot=>slot.reason===null)
      await insertBatchSlots(db,r.tenant_id,r.store_id,input,available)
      const next=addDays(last,1)
      await update('ready',next>through?60:0,next)
      if(available.length)await audit(db,r.tenant_id,r.store_id,null,'interview.recurring.add',r.id,null,
        {first_day:first,last_day:last,published:available.length,skipped:plan.slots.length-available.length})
    })
  }catch(error){
    // Isolate this task from LINE delivery and other stores. Do not advance the
    // cursor on a failed insert or transient database error.
    console.warn(JSON.stringify({event:'interview_recurring_failed',error:error instanceof Error?error.name:'unknown'}))
  }
}

export async function publishInterviewSlot(db:DB,cfg:Config,actor:Actor,store:string,key:string,input:z.infer<typeof interviewSlotInput>) {
  await lockDispatch(db,actor.tenant_id)
  return once(db,cfg,actor,'interview.slot',key,{store,input},async()=>{
    await requireFeature(db,store,'interviews_enabled')
    await recruitmentConnection(db,input.channel)
    const start=new Date(input.starts_at),end=new Date(input.ends_at)
    const duration=+end-+start
    if(input.host_id)await requireHost(db,store,input.host_id)
    if (+start<=Date.now() || duration<interval*60000 || duration>180*60000) {
      throw new Fault(422,'INTERVIEW_TIME','将来の日時を指定し、所要時間を30〜180分にしてください。')
    }
    const location=await locationFor(db,store)
    assertSlotHours(location,start,end)
    if (input.published) {await assertNotHoliday(db,location,start,end);await checkOverlap(db,store,start,end,input.host_id??null)}
    const id=newId()
    await db.query(`INSERT INTO interview_slot(id,tenant_id,store_id,channel_id,starts_at,ends_at,method,instructions,published,host_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[id,actor.tenant_id,store,input.channel,start,end,input.method,input.instructions,input.published,input.host_id??null])
    await recordInterviewHistory(db,{tenant_id:actor.tenant_id,store_id:store},{operation:'interview.slot.create',object_id:id,source:'staff',actor,reason:'面談枠の新規登録',before:null,after:interviewSnapshot({id,starts_at:start,ends_at:end,host_id:input.host_id??null},input.published?'published':'unpublished'),details:{published:input.published}})
    return {id}
  })
}

async function checkOverlap(db:DB,store:string,start:Date,end:Date,host:string|null,exclude?:string) {
  const result=await db.query(`SELECT 1 FROM interview_slot s WHERE s.store_id=$1
    AND s.starts_at<$3 AND s.ends_at>$2 AND s.id IS DISTINCT FROM $4::uuid
    AND ($5::uuid IS NULL OR s.host_id IS NULL OR s.host_id=$5)
    AND ((s.published AND s.method='onsite') OR EXISTS (SELECT 1 FROM interview_booking b WHERE b.slot_id=s.id AND b.status='confirmed'))
    LIMIT 1`,[store,start,end,exclude??null,host])
  if (result.rowCount) throw new Fault(409,'INTERVIEW_OVERLAP','公開・予約済みの面談枠と同じ担当者または店舗の時間が重なっています。')
}

export async function changeInterviewVisibility(db:DB,actor:Actor,store:string,id:string,input:z.infer<typeof interviewVisibility>) {
  await lockDispatch(db,actor.tenant_id)
  const {rows:[slot]}=await db.query<Range&{channel_id:string}>('SELECT * FROM interview_slot WHERE id=$1 AND store_id=$2 FOR UPDATE',[id,store])
  if (!slot) throw missing()
  if (slot.revision!==input.revision) throw conflict()
  if (input.published) {
    await recruitmentConnection(db,slot.channel_id)
    if(slot.method!=='onsite')throw new Fault(422,'INTERVIEW_ONSITE_REQUIRED','公開できる枠は対面面談です。')
    await requireFeature(db,store,'interviews_enabled')
    if(slot.host_id)await requireHost(db,store,slot.host_id)
    if (+slot.starts_at<=Date.now()) throw taken()
    const location=await locationFor(db,store)
    assertSlotHours(location,slot.starts_at,slot.ends_at)
    await assertNotHoliday(db,location,slot.starts_at,slot.ends_at)
    await checkOverlap(db,store,slot.starts_at,slot.ends_at,slot.host_id,id)
  }
  if(slot.published===input.published)return {updated:true}
  await db.query('UPDATE interview_slot SET published=$2,revision=revision+1 WHERE id=$1',[id,input.published])
  await recordInterviewHistory(db,{tenant_id:actor.tenant_id,store_id:store},{operation:'interview.slot.visibility',object_id:id,source:'staff',actor,reason:input.reason,before:interviewSnapshot(slot,slot.published?'published':'unpublished'),after:interviewSnapshot(slot,input.published?'published':'unpublished'),details:{published:input.published}})
  return {updated:true}
}

const selectBooking=`SELECT b.id,b.slot_id,b.status,b.revision,b.applicant_name,s.starts_at,s.ends_at,s.method,s.instructions,s.host_id,h.name AS host_name
  FROM interview_booking b JOIN interview_slot s ON s.id=b.slot_id LEFT JOIN interview_host h ON h.id=s.host_id`
async function ownBooking(db:DB,a:Applicant,id:string) {
  const {rows:[found]}=await db.query<Booking>(selectBooking+' WHERE b.id=$1 AND b.channel_id=$2 AND b.applicant_key=$3',
    [id,a.channel_id,a.applicant_key])
  if (!found) throw missing()
  return found
}

export async function interviewCalendar(db:DB,a:Applicant,google:InterviewGoogle,requested?:string) {
  const location=await locationFor(db,a.store_id)
  const features=await storeFeatures(db,a.store_id)
  const accepting=features.interviews_enabled&&(!a.guest||features.guest_interviews_enabled)
  const start=requested??location.today
  const date=new Date(start+'T00:00:00Z')
  if (!Number.isFinite(+date) || date.toISOString().slice(0,10)!==start) {
    throw new Fault(422,'INTERVIEW_DATE','有効な日付を指定してください。')
  }
  const max=new Date(Date.parse(location.today+'T00:00:00Z')+90*86400000).toISOString().slice(0,10)
  if (start<location.today || start>max) throw new Fault(422,'INTERVIEW_DATE','本日から90日以内の日付を選択してください。')
  const {rows:slots}=await db.query<Pick<Range,'id'|'starts_at'|'ends_at'|'method'>&{available:boolean;calendar_id:string|null}>(`
    SELECT s.id,s.starts_at,s.ends_at,s.method,h.calendar_id,s.starts_at>now() AND
    NOT EXISTS (SELECT 1 FROM interview_booking b WHERE b.slot_id=s.id AND b.status='confirmed') AS available
    FROM interview_slot s LEFT JOIN interview_host h ON h.id=s.host_id
    WHERE s.channel_id=$1 AND s.method='onsite' AND s.published AND $4 AND (s.host_id IS NULL OR ($5 AND h.active))
      AND s.starts_at >= ($2::date::timestamp AT TIME ZONE $3)
      AND s.starts_at < ((($2::date+7)::timestamp+$6::integer*interval '1 minute') AT TIME ZONE $3)
    ORDER BY s.starts_at`,[a.channel_id,start,location.timezone,accepting,features.interviewers_enabled,Math.max(0,location.hours.end-1440)])
  const {rows:bookings}=await db.query<Booking>(selectBooking+` WHERE b.channel_id=$1 AND b.applicant_key=$2
    ORDER BY (b.status='confirmed' AND s.starts_at>now()) DESC, b.updated_at DESC LIMIT 10`,[a.channel_id,a.applicant_key])
  const visible=slots.flatMap(slot=>{
    const pos=slotPosition(location,slot.starts_at,slot.ends_at)
    return pos&&pos.date>=start&&pos.date<addDays(start,7)?[{...slot,...(location.weekly_schedule?{reception_date:pos.date,reception_minute:pos.minutes}:{})}]:[]
  })
  const holiday=await holidayStatuses(db,location,visible)
  for(const slot of visible)if(holiday(slot))slot.available=false
  const candidates=visible.filter(slot=>slot.available)
  let googleUnavailable=false
  if(candidates.length){
    const range={starts_at:candidates[0].starts_at,ends_at:new Date(Math.max(...candidates.map(slot=>+slot.ends_at)))}
    const local=await localBlocks(db,a.store_id,range)
    let external:typeof local=[]
    try {external=await googleBusy(db,google,a.store_id,range,undefined,!!a.guest)}
    catch(error){
      if(!isGoogleAvailabilityFailure(error))throw error
      googleUnavailable=true
    }
    const baseUnavailable=googleUnavailable
    const personal=new Map<string,typeof local|null>()
    if(!baseUnavailable)for(const calendar of new Set(candidates.map(slot=>slot.calendar_id))){
      if(!calendar)continue
      try{personal.set(calendar,await googleBusy(db,google,a.store_id,range,calendar,!!a.guest))}
      catch(error){
        if(!isGoogleAvailabilityFailure(error))throw error
        googleUnavailable=true
        personal.set(calendar,null)
      }
    }
    for(const slot of candidates) {
      const host=slot.calendar_id?personal.get(slot.calendar_id):[]
      slot.available=!baseUnavailable&&host!==null&&!local.some(block=>overlaps(slot,block))&&
        !external.some(busy=>overlaps(slot,busy))&&!host?.some(busy=>overlaps(slot,busy))
    }
  }
  return {store:location.name,timezone:location.timezone,today:location.today,hours:location.hours,weekly_hours:!!location.weekly_schedule,
    ...(location.weekly_schedule?{reception_minutes:[...new Set([...location.weekly_schedule.days.flat(),...(location.weekly_schedule.holiday.mode==='custom'?location.weekly_schedule.holiday.windows:[])].flatMap(w=>Array.from({length:(w.end-w.start)/interval},(_,i)=>w.start+i*interval)))].sort((a,b)=>a-b)}:{}),
    interviews_enabled:accepting,availability_warning:googleUnavailable,
    slots:visible.map(({calendar_id,...slot})=>slot),bookings:bookings.map(b=>a.guest?visibleBooking(b):{...visibleBooking(b),applicant_name:"",instructions:null})}
}

function visibleBooking(booking:Booking) {
  const {instructions,host_id,host_name,...fields}=booking
  return {...fields,instructions:booking.status==='confirmed'?instructions:null}
}

async function availableSlot(db:DB,a:Applicant,id:string,google:InterviewGoogle) {
  await requireFeature(db,a.store_id,'interviews_enabled')
  if(a.guest)await requireFeature(db,a.store_id,'guest_interviews_enabled')
  const {rows:[slot]}=await db.query<Range & {calendar_id:string|null}>(`SELECT s.id,s.starts_at,s.ends_at,s.host_id,h.calendar_id
    FROM interview_slot s LEFT JOIN interview_host h ON h.id=s.host_id WHERE s.id=$1 AND s.channel_id=$2
    AND s.published AND s.starts_at>clock_timestamp() AND s.method='onsite'
    AND NOT EXISTS (SELECT 1 FROM interview_booking b WHERE b.slot_id=s.id AND b.status='confirmed')`,[id,a.channel_id])
  if (!slot) throw taken()
  if(slot.host_id)await requireHost(db,a.store_id,slot.host_id)
  const location=await locationFor(db,a.store_id)
  if (!slotPosition(location,slot.starts_at,slot.ends_at)) throw taken()
  if(await holidayFor(db,location,slot))throw taken()
  try{await requireFree(db,google,a.store_id,slot,slot.calendar_id??undefined,!!a.guest)}
  catch(error){
    if(isGoogleAvailabilityFailure(error)&&error.code!=='GOOGLE_UNAVAILABLE')throw new Fault(503,'GOOGLE_UNAVAILABLE','店舗のGoogleカレンダーを確認できないため、現在この枠は予約できません。時間をおいてお試しください。',true)
    throw error
  }
  if (+slot.starts_at<=Date.now()) throw taken()
}

export async function confirmInterview(db:DB,cfg:Config,a:Applicant,input:z.infer<typeof interviewCreate>,google:InterviewGoogle,guestEmail?:string) {
  const {rows:[current]}=await db.query<Booking>(selectBooking+` WHERE b.channel_id=$1 AND b.applicant_key=$2
    AND b.status='confirmed'`,[a.channel_id,a.applicant_key])
  if (current && +current.starts_at>Date.now()) {
    if (current.slot_id===input.slot && current.applicant_name===input.name) return visibleBooking(current)
    throw new Fault(409,'INTERVIEW_ALREADY_BOOKED','確定済みの面談があります。日程変更から手続きしてください。')
  }
  await availableSlot(db,a,input.slot,google)
  // Past appointments stay in history without blocking a new reservation.
  if(current){
    await db.query("UPDATE interview_booking SET status='completed' WHERE id=$1",[current.id])
    await recordInterviewHistory(db,a,{operation:'interview.completed',object_id:current.id,source:'system',reason:'次回の予約に伴い過去の面談を完了扱い',before:interviewSnapshot(current,current.status),after:interviewSnapshot(current,'completed'),details:{slot:current.slot_id,previous_slot:current.slot_id}})
  }
  const id=newId()
  const emailBox=guestEmail?seal(cfg,'guest-interview-email:'+id,guestEmail):null
  await db.query(`INSERT INTO interview_booking (id,tenant_id,store_id,channel_id,applicant_key,slot_id,applicant_name,status,guest_email_box)
    VALUES($1,$2,$3,$4,$5,$6,$7,'confirmed',$8)`,[id,a.tenant_id,a.store_id,a.channel_id,a.applicant_key,input.slot,input.name,emailBox])
  if (a.link_token_hash) {
    // トークン経路: 予約確定と同一トランザクションでリンクを消費する。
    await db.query('UPDATE interview_link_token SET used_at=now() WHERE token_hash=$1 AND used_at IS NULL',
      [a.link_token_hash])
  }
  if(!a.guest){
    const subject=recruitmentSubject(a)
    await ensureRecruitmentCase(db,subject)
    await refreshMenu(db,subject)
    await setWaitlist(db,subject,null)
    // D4: トークン経路では変更・取消用の新しいリンクを発行し、確定通知に同梱する。
    const manageUrl=a.link_token_hash?await issueManageInterviewLink(db,cfg,subject,id):undefined
    await scheduleInterviewNotices(db,cfg,subject,manageUrl)
    // 採用シナリオの実配信（026）: 面談予約を開始イベントとして発行する。
    await emitApplicantEvent(db,{tenant_id:a.tenant_id,store_id:a.store_id,channel_id:a.channel_id,
      applicant_key:a.applicant_key},'interview:'+id+':1:booked','interview_booked',new Date(),{id,revision:1})
  }
  await applyApplicantTagRules(db,a,'interview_booked')
  await queueGoogleSync(db,a.store_id,id)
  const confirmed=await ownBooking(db,a,id)
  await recordInterviewHistory(db,a,{operation:'interview.confirm',object_id:id,source:a.guest?'applicant_web':'applicant_line',before:null,after:interviewSnapshot(confirmed,'confirmed'),details:{slot:input.slot}})
  return visibleBooking(confirmed)
}

export async function updateInterview(db:DB,cfg:Config,a:Applicant,id:string,input:z.infer<typeof interviewChange>,google:InterviewGoogle,staffChange?:{actor:Actor;reason:string}) {
  const existing=await ownBooking(db,a,id)
  if (existing.status==='cancelled' && input.action==='cancel') return visibleBooking(existing)
  if (input.action==='reschedule' && existing.status==='confirmed' && existing.slot_id===input.slot) return visibleBooking(existing)
  if (existing.revision!==input.revision || existing.status!=='confirmed' || +existing.starts_at<=Date.now()) throw conflict()
  if (input.action==='reschedule') await availableSlot(db,a,input.slot,google)
  await db.query(`UPDATE interview_booking SET slot_id=$2,status=$3,revision=revision+1,updated_at=now()
    WHERE id=$1`,[id,input.action==='reschedule'?input.slot:existing.slot_id,input.action==='cancel'?'cancelled':'confirmed'])
  const changed=await ownBooking(db,a,id)
  await recordInterviewHistory(db,a,{operation:input.action==='reschedule'?'interview.reschedule':'interview.cancel',object_id:id,
    source:staffChange?'staff':a.guest?'applicant_web':'applicant_line',actor:staffChange?.actor,reason:staffChange?.reason,
    before:interviewSnapshot(existing,existing.status),after:interviewSnapshot(changed,changed.status),
    details:{previous_slot:existing.slot_id,slot:changed.slot_id,...(staffChange?{applicant_notified:true}:{})}})
  const subject=recruitmentSubject(a)
  if(!a.guest)await refreshMenu(db,subject)
  await onInterviewReleased(db,cfg,subject,existing)
  if(!a.guest&&input.action==='reschedule'){
    let manage=!!a.link_token_hash
    if(staffChange){
      const features=await storeFeatures(db,a.store_id)
      if(features.token_interviews_enabled&&features.reminders_enabled){
        manage=!!(await db.query(`SELECT 1 FROM workflow_contact WHERE channel_id=$1 AND purpose='recruitment' AND subject=$2 AND notices`,[a.channel_id,a.applicant_key])).rowCount
      }
    }
    await scheduleInterviewNotices(db,cfg,subject,manage?await issueManageInterviewLink(db,cfg,subject,id):undefined)
  }
  if(!a.guest){
    // 採用シナリオの実配信（026）: 面談の変更・取消を開始イベントとして発行する。
    const nextRevision=existing.revision+1
    const cancelled=input.action==='cancel'
    await emitApplicantEvent(db,{tenant_id:a.tenant_id,store_id:a.store_id,channel_id:a.channel_id,
      applicant_key:a.applicant_key},
      'interview:'+id+':'+nextRevision+':'+(cancelled?'cancelled':'changed'),
      cancelled?'interview_cancelled':'interview_changed',new Date(),{id,revision:nextRevision})
  }
  await applyApplicantTagRules(db,a,input.action==='cancel'?'interview_cancelled':'interview_booked')
  await queueGoogleSync(db,a.store_id,id)
  return visibleBooking(changed)
}

/** Staff operations are explicitly authorized in the selected store. The
 * original applicant identity is resolved server-side; a public URL never
 * grants this authority. The reason and applicant-contact attestation are
 * required, and all existing availability and Google sync checks still apply. */
export async function updateStaffInterview(db:DB,cfg:Config,actor:Actor,store:string,id:string,input:z.infer<typeof staffInterviewChange>,google:InterviewGoogle){
  await lockDispatch(db,actor.tenant_id)
  const {rows:[booking]}=await db.query<Applicant&{guest_booking:boolean;revision:number;status:string}>(`SELECT tenant_id,store_id,channel_id,applicant_key,
    guest_email_box IS NOT NULL AS guest_booking,revision,status FROM interview_booking WHERE id=$1 AND store_id=$2 FOR UPDATE`,[id,store])
  if(!booking)throw missing()
  if(booking.revision!==input.revision||booking.status!=='confirmed')throw conflict()
  await recruitmentConnection(db,booking.channel_id)
  const applicant:Applicant={tenant_id:booking.tenant_id,store_id:booking.store_id,channel_id:booking.channel_id,applicant_key:booking.applicant_key,
    ...(booking.guest_booking?{guest:true}:{})}
  const change=input.action==='reschedule'?{action:input.action,slot:input.slot,revision:input.revision}:{action:input.action,revision:input.revision}
  return {booking:await updateInterview(db,cfg,applicant,id,change,google,{actor,reason:input.reason}),channel_id:booking.channel_id}
}
