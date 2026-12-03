import type pg from 'pg'
import {newId,tx,type DB} from './core.js'
import {localTime,schedulePosition} from '../public/interview/hours.mjs'
import {weeklyPosition,type WeeklySchedule} from '../public/interview/weekly-hours.mjs'

// Official Cabinet Office calendar: https://www8.cao.go.jp/chosei/shukujitsu/gaiyou.html
// Initial fallback only. Every successfully checked official year replaces the
// fallback for that year, including corrections that remove a holiday.
const shipped:Record<number,string[]>={
  2025:['01-01','01-13','02-11','02-23','02-24','03-20','04-29','05-03','05-04','05-05','05-06','07-21','08-11','09-15','09-23','10-13','11-03','11-23','11-24'],
  2026:['01-01','01-12','02-11','02-23','03-20','04-29','05-03','05-04','05-05','05-06','07-20','08-11','09-21','09-22','09-23','10-12','11-03','11-23'],
  2027:['01-01','01-11','02-11','02-23','03-21','03-22','04-29','05-03','05-04','05-05','07-19','08-11','09-20','09-23','10-11','11-03','11-23'],
}
const initialYears=Object.fromEntries(Object.entries(shipped).map(([year,dates])=>[year,dates.map(date=>year+'-'+date)]))
export const officialHolidayCSV='https://www8.cao.go.jp/chosei/shukujitsu/syukujitsu.csv'
type Years=Record<string,string[]>
type CatalogRow={years:Years;revision:number;last_attempt_at:Date|null;last_success_at:Date|null;last_change_at:Date|null;next_attempt_at:Date;last_error:string|null}
export type HolidayStatus='holiday'|'holiday_unavailable'|null
const mergeYears=(years:Years={})=>({...initialYears,...years})
const validDate=(year:string,month:string,day:string)=>{
  const date=year+'-'+month.padStart(2,'0')+'-'+day.padStart(2,'0')
  const at=new Date(date+'T00:00:00Z')
  return Number.isFinite(+at)&&at.toISOString().slice(0,10)===date?date:null
}

export function parseOfficialHolidays(csv:string){
  const lines=csv.trim().replace(/^\uFEFF/,'').split(/\r?\n/)
  if(!lines[0]?.includes('国民の祝日・休日月日'))throw new Error('Holiday CSV header')
  const years=new Map<number,Set<string>>()
  for(const line of lines.slice(1)){
    if(!line.trim())continue
    const match=/^(\d{4})\/(\d{1,2})\/(\d{1,2}),(.+)$/.exec(line)
    if(!match)throw new Error('Holiday CSV row')
    const year=Number(match[1]),date=validDate(match[1],match[2],match[3])
    if(!date)throw new Error('Holiday CSV date')
    if(!years.has(year))years.set(year,new Set())
    if(years.get(year)!.has(date))throw new Error('Holiday CSV duplicate')
    years.get(year)!.add(date)
  }
  // Current/future years must be complete. A partial response must never
  // remove known holidays or make an unpublished year look like weekdays.
  return new Map([...years].filter(([year,dates])=>dates.size>=16&&dates.has(year+'-01-01')&&dates.has(year+'-11-23')))
}
export async function holidayCatalog(db:DB){
  const {rows:[row]}=await db.query<CatalogRow>('SELECT years,revision,last_attempt_at,last_success_at,last_change_at,next_attempt_at,last_error FROM japan_holiday_catalog WHERE singleton')
  if(!row)throw new Error('Holiday catalog row missing')
  const years=mergeYears(row.years)
  const byYear=new Map(Object.entries(years).map(([year,dates])=>[year,new Set(dates)]))
  return {...row,years,through_year:Math.max(...Object.keys(years).map(Number)),status:(date:string):HolidayStatus=>{
    const dates=byYear.get(date.slice(0,4))
    return !dates?'holiday_unavailable':dates.has(date)?'holiday':null
  }}
}
export async function japaneseHolidayStatus(date:string,db?:DB):Promise<HolidayStatus>{
  if(db)return (await holidayCatalog(db)).status(date)
  const dates=initialYears[date.slice(0,4)]
  return !dates?'holiday_unavailable':dates.includes(date)?'holiday':null
}
export async function storeHolidayStatus(db:DB,store:string,start:Date,end:Date){
  const {rows:[settings]}=await db.query<{interview_holidays_closed:boolean;timezone:string;weekly:WeeklySchedule|null;start:number;end:number}>(
    `SELECT interview_holidays_closed,timezone,interview_weekly_schedule AS weekly,
      interview_open_minute AS start,interview_close_minute AS end FROM store WHERE id=$1`,[store])
  if(!settings?.interview_holidays_closed)return null
  const pos=settings.weekly?weeklyPosition(start,end,settings.timezone,settings.weekly):
    schedulePosition(start,settings.timezone,{start:settings.start,end:settings.end})
  return pos?japaneseHolidayStatus(pos.date,db):'holiday_unavailable'
}

// The existing production scheduler calls this each sweep. A durable claim
// allows only one request when due, even across concurrent Cloud Run instances.
// Normal checks occur daily at 04:00 JST; a failure retries after one hour.
export async function refreshJapanHolidays(pool:pg.Pool,request=fetch,now=new Date()){
  const attempt=newId()
  const {rows:[claim]}=await pool.query<{years:Years;revision:number}>(`UPDATE japan_holiday_catalog
    SET attempt_id=$1,last_attempt_at=clock_timestamp(),next_attempt_at=clock_timestamp()+interval '10 minutes'
    WHERE singleton AND next_attempt_at<=clock_timestamp() RETURNING years,revision`,[attempt])
  if(!claim)return {status:'not_due' as const}
  let failure:'source_unavailable'|'invalid_data'='source_unavailable'
  try{
    const response=await request(officialHolidayCSV,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(5000)})
    if(!response.ok)throw new Error('Holiday source unavailable')
    const bytes=await response.arrayBuffer()
    failure='invalid_data'
    if(!bytes.byteLength||bytes.byteLength>500000)throw new Error('Holiday CSV size')
    const parsed=parseOfficialHolidays(new TextDecoder('shift_jis',{fatal:true}).decode(bytes))
    const currentYear=Number(localTime(now,'Asia/Tokyo').date.slice(0,4))
    const previous=mergeYears(claim.years)
    if(!parsed.has(currentYear)||Object.keys(previous).some(year=>Number(year)>=currentYear&&!parsed.has(Number(year))))throw new Error('Holiday CSV coverage incomplete')
    // Retain all previously verified years; replace each complete official year
    // atomically, so removals are recognized as well as additions.
    const official=Object.fromEntries([...parsed].filter(([year])=>year>=2025).map(([year,dates])=>[String(year),[...dates].sort()]))
    const next={...claim.years,...official},effective=mergeYears(next)
    const oldDates=new Set(Object.values(previous).flat()),newDates=new Set(Object.values(effective).flat())
    const added=[...newDates].filter(date=>!oldDates.has(date)).sort()
    const removed=[...oldDates].filter(date=>!newDates.has(date)).sort()
    const changed=!!(added.length||removed.length)
    const revision=claim.revision+Number(changed)
    const committed=await tx(pool,async db=>{
      const result=await db.query(`UPDATE japan_holiday_catalog SET years=$2,revision=$3,last_success_at=clock_timestamp(),
        last_change_at=CASE WHEN $4 THEN clock_timestamp() ELSE last_change_at END,last_error=NULL,attempt_id=NULL,
        next_attempt_at=((date_trunc('day',(clock_timestamp() AT TIME ZONE 'Asia/Tokyo')-interval '4 hours')+interval '1 day 4 hours') AT TIME ZONE 'Asia/Tokyo')
        WHERE singleton AND attempt_id=$1`,[attempt,JSON.stringify(next),revision,changed])
      if(result.rowCount&&changed)await db.query('INSERT INTO japan_holiday_change(revision,added_dates,removed_dates) VALUES($1,$2,$3)',[revision,added,removed])
      return !!result.rowCount
    })
    if(!committed)return {status:'superseded' as const}
    console.info(JSON.stringify({event:'japan_holiday_catalog_verified',revision,through_year:Math.max(...Object.keys(effective).map(Number)),added:added.length,removed:removed.length}))
    return {status:'verified' as const,revision,added,removed}
  }catch{
    await pool.query(`UPDATE japan_holiday_catalog SET last_error=$2,attempt_id=NULL,next_attempt_at=clock_timestamp()+interval '1 hour'
      WHERE singleton AND attempt_id=$1`,[attempt,failure])
    console.warn(JSON.stringify({severity:'WARNING',event:'japan_holiday_catalog_failed',reason:failure}))
    return {status:'failed' as const,reason:failure}
  }
}
