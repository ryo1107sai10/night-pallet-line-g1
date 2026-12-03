import {dayMinutes,interval,localTime,shiftDay,timeOptions} from './hours.mjs'
export const weekdays=['日','月','火','水','木','金','土']
export const weekday=date=>new Date(date+'T00:00:00Z').getUTCDay()
export const legacyWeekly=(hours,closed=false)=>({days:Array.from({length:7},()=>[{start:hours.start,end:hours.end}]),holiday:{mode:closed?'closed':'normal',windows:[]},breaks:[]})
export function weeklyBounds(schedule,fallback={start:1080,end:1440}){
  const all=[...schedule.days.flat(),...(schedule.holiday.mode==='custom'?schedule.holiday.windows:[])]
  return all.length?{start:Math.min(...all.map(v=>v.start)),end:Math.max(...all.map(v=>v.end))}:fallback
}
// All times are relative to the reception day, including extended 24:00+ values.
// Subtract breaks before generating slots so no appointment can span a break.
export function subtractBreaks(windows,breaks){
  return breaks.reduce((ranges,b)=>ranges.flatMap(r=>{
    if(b.start>=r.end||b.end<=r.start)return [r]
    return [...(r.start<b.start?[{start:r.start,end:b.start}]:[]),...(b.end<r.end?[{start:b.end,end:r.end}]:[])]
  }),windows).sort((a,b)=>a.start-b.start)
}
export function windowsForDay(schedule,date,isHoliday=false){
  const windows=isHoliday&&schedule.holiday.mode!=='normal'?(schedule.holiday.mode==='closed'?[]:schedule.holiday.windows):schedule.days[weekday(date)]
  return subtractBreaks(windows,schedule.breaks)
}
export function validStartTimes(schedule,date,length,isHoliday=false){
  return [...new Set(windowsForDay(schedule,date,isHoliday).flatMap(w=>w.end-w.start<length?[]:timeOptions(w.start,w.end-length,true)))].sort((a,b)=>a-b)
}
export function weeklyPosition(start,end,zone,schedule,isHoliday=()=>false){
  const first=localTime(start,zone),last=localTime(end,zone)
  const dayDiff=(Date.parse(last.date+'T00:00:00Z')-Date.parse(first.date+'T00:00:00Z'))/86400000
  if(!Number.isInteger(dayDiff)||dayDiff<0||dayDiff>1||first.seconds!==0||last.seconds!==0||
    new Date(start).getUTCMilliseconds()||new Date(end).getUTCMilliseconds()||+new Date(end)<=+new Date(start)||
    first.minutes%interval||last.minutes%interval)return null
  // A civil-day window takes precedence if two reception days would refer to the same instant.
  for(const offset of [0,1]){
    const date=shiftDay(first.date,-offset),minutes=first.minutes+offset*dayMinutes,through=last.minutes+(dayDiff+offset)*dayMinutes
    if(windowsForDay(schedule,date,isHoliday(date)).some(w=>w.start<=minutes&&through<=w.end&&through>minutes))return {date,minutes,seconds:0}
  }
  return null
}
