import type {DB} from './core.js'
import {localTime} from '../public/interview/hours.mjs'
// Official Cabinet Office calendar: https://www8.cao.go.jp/chosei/shukujitsu/gaiyou.html
// Bundled 2025–2027; for later unpublished years, refresh from the official CSV.
const calendar=new Map<number,Set<string>>()
const shipped:Record<number,string[]>={
  2025:['01-01','01-13','02-11','02-23','02-24','03-20','04-29','05-03','05-04','05-05','05-06','07-21','08-11','09-15','09-23','10-13','11-03','11-23','11-24'],
  2026:['01-01','01-12','02-11','02-23','03-20','04-29','05-03','05-04','05-05','05-06','07-20','08-11','09-21','09-22','09-23','10-12','11-03','11-23'],
  2027:['01-01','01-11','02-11','02-23','03-21','03-22','04-29','05-03','05-04','05-05','07-19','08-11','09-20','09-23','10-11','11-03','11-23'],
}
for(const [year,dates] of Object.entries(shipped))calendar.set(Number(year),new Set(dates.map(date=>year+'-'+date)))
export const officialHolidayCSV='https://www8.cao.go.jp/chosei/shukujitsu/syukujitsu.csv'
export function parseOfficialHolidays(csv:string){
  const lines=csv.trim().split(/\r?\n/)
  if(!lines[0]?.includes('国民の祝日・休日月日'))throw new Error('Holiday CSV header')
  const years=new Map<number,Set<string>>()
  for(const line of lines.slice(1)){
    const match=/^(\d{4})\/(\d{1,2})\/(\d{1,2}),(.+)$/.exec(line)
    if(!match)continue
    const year=Number(match[1]),date=match[1]+'-'+match[2].padStart(2,'0')+'-'+match[3].padStart(2,'0')
    const at=new Date(date+'T00:00:00Z')
    if(!Number.isFinite(+at)||at.toISOString().slice(0,10)!==date)continue
    if(!years.has(year))years.set(year,new Set())
    years.get(year)!.add(date)
  }
  return new Map([...years].filter(([year,dates])=>dates.size>=16&&dates.has(year+'-01-01')&&dates.has(year+'-11-23')))
}
let lastAttempt=0,pending:Promise<void>|undefined
async function refresh(){
  if(pending)return pending
  if(Date.now()-lastAttempt<3600000)return
  lastAttempt=Date.now()
  pending=(async()=>{try{
    const response=await fetch(officialHolidayCSV,{redirect:'error',signal:AbortSignal.timeout(3500)})
    if(!response.ok)return
    const bytes=await response.arrayBuffer()
    if(bytes.byteLength>500000)return
    for(const [year,dates] of parseOfficialHolidays(new TextDecoder('shift_jis').decode(bytes)))calendar.set(year,dates)
  }catch{/* Unknown years must not be treated as ordinary weekdays. */}})().finally(()=>{pending=undefined})
  return pending
}
export async function japaneseHolidayStatus(date:string):Promise<'holiday'|'holiday_unavailable'|null>{
  const year=Number(date.slice(0,4))
  if(!calendar.has(year))await refresh()
  const dates=calendar.get(year)
  return !dates?'holiday_unavailable':dates.has(date)?'holiday':null
}
export async function storeHolidayStatus(db:DB,store:string,instant:Date){
  const {rows:[settings]}=await db.query<{interview_holidays_closed:boolean;timezone:string}>(
    'SELECT interview_holidays_closed,timezone FROM store WHERE id=$1',[store])
  return settings?.interview_holidays_closed?japaneseHolidayStatus(localTime(instant,settings.timezone).date):null
}
