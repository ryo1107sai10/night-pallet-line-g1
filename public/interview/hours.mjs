export const interval=30
export const defaultHours=Object.freeze({start:18*60,end:24*60})
export const clockLabel=minutes=>String(Math.floor(minutes/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0')

export const dayMinutes=1440
const dayMs=86400000
export const shiftDay=(date,days)=>new Date(Date.parse(date+'T00:00:00Z')+days*dayMs).toISOString().slice(0,10)
export const scheduleLabel=minutes=>minutes>=1440&&minutes!==1440?clockLabel(minutes)+'（翌'+clockLabel(minutes-1440)+'）':clockLabel(minutes)
export function deriveInterviewHours(business){
  const duration=business.close-business.open+business.before+business.after
  if(duration>=dayMinutes)return {start:0,end:dayMinutes}
  const start=((business.open-business.before)%dayMinutes+dayMinutes)%dayMinutes
  return {start,end:start+duration}
}
// Convert a reception date plus an extended clock value to a civil date/time
// before timezone conversion. Midnight belongs to the following civil date.
export function scheduleDateTime(date,minute){
  if(!Number.isInteger(minute)||minute<0||minute>2880)return ''
  return shiftDay(date,Math.floor(minute/dayMinutes))+'T'+clockLabel(minute%dayMinutes)
}
export function schedulePosition(instant,zone,hours){
  const local=localTime(instant,zone),spill=hours.end-dayMinutes
  if(spill>0&&local.minutes<spill)return {...local,date:shiftDay(local.date,-1),minutes:local.minutes+dayMinutes}
  return local
}
export function timeOptions(start,end,includingEnd=false){
  return Array.from({length:Math.max(0,(end-start)/interval+Number(includingEnd))},(_,index)=>start+index*interval)
}

const formats=new Map()
export function localTime(instant,zone){
  if(!formats.has(zone)) formats.set(zone,new Intl.DateTimeFormat('en-GB',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}))
  const parts=Object.fromEntries(formats.get(zone).formatToParts(new Date(instant)).map(({type,value})=>[type,value]))
  return {date:parts.year+'-'+parts.month+'-'+parts.day,minutes:Number(parts.hour)*60+Number(parts.minute),seconds:Number(parts.second)}
}

function endMinute(first,last){
  if(first.date===last.date)return last.minutes
  const tomorrow=new Date(Date.parse(first.date+'T00:00:00Z')+86400000).toISOString().slice(0,10)
  return last.date===tomorrow && last.minutes===0 && last.seconds===0 ? 1440 : null
}

export function lastMinute(start,end,zone){
  return endMinute(localTime(start,zone),localTime(end,zone))
}

export function fitsHours(start,end,zone,hours){
  const first=schedulePosition(start,zone,hours),last=localTime(end,zone)
  const days=(Date.parse(last.date+'T00:00:00Z')-Date.parse(first.date+'T00:00:00Z'))/dayMs
  const through=days*dayMinutes+last.minutes
  return Number.isInteger(days) && days>=0 && days<=1 && first.seconds===0 && last.seconds===0 &&
    new Date(start).getUTCMilliseconds()===0 && new Date(end).getUTCMilliseconds()===0 &&
    first.minutes%interval===0 && through%interval===0 && first.minutes>=hours.start &&
    through<=hours.end && through>first.minutes && +new Date(end)>+new Date(start)
}
