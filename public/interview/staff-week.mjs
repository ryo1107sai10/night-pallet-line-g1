import {clockLabel,interval,shiftDay,schedulePosition,timeOptions} from './hours.mjs'
import {legacyWeekly,validStartTimes,weekday,weekdays} from './weekly-hours.mjs'
import {localInstant} from '../studio/engine.mjs'
import {scheduleDateTime} from './hours.mjs'

const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n}
const addButton=(text,click,cls)=>{const b=el('button',text,cls);b.type='button';b.onclick=click;return b}
const overlap=(a,b,range)=>a<Date.parse(range.ends_at)&&b>Date.parse(range.starts_at)
export const mondayOf=date=>shiftDay(date,-((weekday(date)+6)%7))
const monthLabel=date=>Number(date.slice(0,4))+'年'+Number(date.slice(5,7))+'月'
const brief=date=>Number(date.slice(5,7))+'/'+Number(date.slice(8,10))
const pos=(slot,settings)=>slot.reception_date?{date:slot.reception_date,minutes:slot.reception_minute}:schedulePosition(slot.starts_at,settings.timezone,settings.hours)
const duration=slot=>(Date.parse(slot.ends_at)-Date.parse(slot.starts_at))/60000

export function staffWeekModel(settings,availability,now=Date.now()){
  const week=settings.week??{start:mondayOf(settings.today),earliest:mondayOf(shiftDay(settings.today,-90)),latest:mondayOf(shiftDay(settings.today,90)),google_status:'not_required',google_busy:[]}
  const dates=Array.from({length:7},(_,i)=>shiftDay(week.start,i))
  const blocks=week.local_blocks??availability.blocks??[]
  const schedule=settings.weekly_schedule??legacyWeekly(settings.hours,settings.holidays_closed)
  const holidays=new Set(settings.holiday_dates??[])
  const ranges=[...schedule.days.flat(),...(schedule.holiday.mode==='custom'?schedule.holiday.windows:[])]
  const times=new Set(ranges.flatMap(r=>timeOptions(r.start,r.end)))
  const grouped=new Map()
  for(const slot of settings.slots){
    const {date,minutes}=pos(slot,settings)
    if(!dates.includes(date))continue
    for(let minute=minutes;minute<minutes+duration(slot)&&minute<2880;minute+=interval){
      times.add(minute)
      const key=date+'/'+minute
      if(!grouped.has(key))grouped.set(key,[])
      grouped.get(key).push(slot)
    }
  }
  const allowed=new Map(dates.map(date=>[date,new Set(validStartTimes(schedule,date,interval,holidays.has(date)))]))
  const cells=new Map()
  for(const date of dates)for(const minute of times){
    const key=date+'/'+minute,slots=grouped.get(key)??[]
    const start=localInstant(scheduleDateTime(date,minute),settings.timezone)
    const end=start===null?null:start+interval*60000
    const stopped=start!==null&&blocks.some(b=>overlap(start,end,b))
    const googleBusy=start!==null&&(week.google_busy??[]).some(b=>overlap(start,end,b))
    const googleUnknown=week.google_status==='unavailable'
    let kind,reason
    if(slots.length){
      if(slots.some(s=>s.booking_id)){kind='booked';reason='予約済み'}
      else if(start===null||start<=now){kind='past';reason='受付終了'}
      else if(slots.some(s=>s.published&&s.in_hours&&!s.host_unavailable&&!s.holiday_status&&!s.google_status&&!s.line_disconnected_at&&!blocks.some(block=>overlap(Date.parse(s.starts_at),Date.parse(s.ends_at),block)))&&!stopped&&!googleBusy&&!googleUnknown&&settings.interviews_enabled){kind='open';reason='公開中'}
      else if(slots.every(s=>!s.published)){kind='private';reason='非公開'}
      else{kind='blocked';reason=googleBusy||slots.some(s=>s.google_status==='google_busy')?'Google予定と重複':googleUnknown||slots.some(s=>s.google_status==='google_unavailable')?'Googleカレンダー確認不可':stopped?'受付停止時間':slots.some(s=>s.holiday_status)?'祝日・休日':slots.some(s=>s.host_unavailable)?'面談担当者が無効':'受付不可'}
    }else if(start===null||start<=now){kind='unavailable';reason='受付終了'}
    else if(date>shiftDay(settings.today,90)){kind='unavailable';reason='公開対象期間外'}
    else if(!settings.interviews_enabled||!settings.channels?.length){kind='unavailable';reason='新規登録不可'}
    else if(schedule.holiday.mode!=='normal'&&settings.holiday_data?.through_year&&Number(date.slice(0,4))>settings.holiday_data.through_year){kind='unavailable';reason='祝日情報を確認できません'}
    else if(!allowed.get(date).has(minute)){kind='unavailable';reason='受付時間外・定休日・休憩'}
    else if(stopped||googleBusy||googleUnknown){kind='unavailable';reason=stopped?'受付停止時間':googleBusy?'Google予定と重複':'Googleカレンダー確認不可'}
    else {kind='new';reason='登録できる時間帯'}
    cells.set(key,{date,minute,slots,kind,reason})
  }
  return {week,dates,times:[...times].sort((a,b)=>a-b),cells,holidays}
}
const marks={new:'＋',open:'○',booked:'予約',private:'×',blocked:'×',past:'×',unavailable:'×'}
export function drawStaffWeek(root,settings,availability,callbacks){
  const {week,dates,times,cells,holidays}=staffWeekModel(settings,availability)
  root.replaceChildren()
  const bar=el('div',null,'weekbar staff-weekbar')
  const back=addButton('‹ 前の週',()=>callbacks.navigate(shiftDay(week.start,-7)))
  const next=addButton('次の週 ›',()=>callbacks.navigate(shiftDay(week.start,7)))
  back.disabled=week.start<=week.earliest;next.disabled=week.start>=week.latest
  const current=addButton('今週',()=>callbacks.navigate('current'),'secondary')
  const period=el('strong',brief(dates[0])+' 〜 '+brief(dates[6]),'staff-week-period')
  bar.append(back,el('div',null,'staff-week-middle'),next);bar.children[1].append(period,current)
  const legend=el('ul',null,'calendar-legend staff-week-legend')
  for(const [kind,label] of [['new','＋ 登録可'],['open','○ 公開中（空き）'],['booked','予約 予約済み'],['blocked','× 受付不可・非公開・受付終了']]){
    const item=el('li',label,'staff-legend-'+kind);legend.append(item)
  }
  root.append(bar,legend,el('p','＋を押すとその日時の登録画面へ。登録済みの枠を押すと予約情報・公開設定を確認できます。','field-hint'))
  if(callbacks.batch){
    const shortcut=addButton('この週の枠をまとめて設定',()=>callbacks.batch(dates[0],dates[6]),'secondary staff-week-batch')
    shortcut.disabled=!settings.interviews_enabled||!settings.channels?.length||dates[6]<settings.today
    root.append(shortcut)
  }
  if(week.google_status==='unavailable')root.append(el('p','Googleカレンダーの空き時間を確認できません。連携を確認してください。確認できない日時は「＋」を表示しません。','notice'))
  if(settings.hours.end>1440||times.some(t=>t>=1440))root.append(el('p','24:00以降は翌日です。祝日・休憩は営業日単位で判定します。','small'))
  if(!times.length){root.append(el('p','受付時間がありません。曜日別の予約受付時間を設定してください。'));return}
  const table=el('table',null,'weekly-calendar staff-week-table')
  table.append(el('caption','面談枠管理の週間カレンダー','visually-hidden'))
  const cols=el('colgroup'),timeCol=el('col',null,'calendar-time-col'),dateCols=el('col')
  dateCols.span=7;cols.append(timeCol,dateCols);table.append(cols)
  const thead=table.createTHead(),months=thead.insertRow()
  const timeHeading=el('th','時刻','calendar-time-heading');timeHeading.scope='col';timeHeading.rowSpan=2
  const a=monthLabel(dates[0]),b=monthLabel(dates[6]),month=el('th',a===b?a:a+' – '+b,'calendar-month');month.colSpan=7
  months.append(timeHeading,month)
  const head=thead.insertRow()
  for(const date of dates){
    const index=weekday(date),holiday=holidays.has(date)
    const th=el('th',null,holiday||index===0?'sunday':index===6?'saturday':'')
    th.scope='col';if(date===settings.today)th.classList.add('staff-week-today')
    th.setAttribute('aria-label',date+' '+weekdays[index]+'曜日'+(holiday?' 祝日':''))
    const day=el('time',String(Number(date.slice(8,10))));day.dateTime=date
    th.append(day,el('small',weekdays[index]+(holiday?'・祝':'')));head.append(th)
  }
  const body=table.createTBody()
  for(const minute of times){
    const row=body.insertRow(),th=el('th',clockLabel(minute));th.scope='row';row.append(th)
    for(const date of dates){
      const cell=row.insertCell(),info=cells.get(date+'/'+minute)
      cell.classList.add('staff-cell-'+info.kind)
      const label=date+' '+clockLabel(minute)+' '+info.reason+(info.slots.length>1?' '+info.slots.length+'件':'')
      if(info.kind==='new'||info.slots.length){
        const btn=addButton(marks[info.kind]+(marks[info.kind]!=='×'&&info.slots.length>1?'·'+info.slots.length:''),()=>{
          for(const selected of root.querySelectorAll('[aria-pressed="true"]'))selected.setAttribute('aria-pressed','false')
          btn.setAttribute('aria-pressed','true')
          if(info.slots.length)callbacks.select(info.slots,info)
          else callbacks.create(info.date,info.minute)
        },'staff-week-cell')
        btn.setAttribute('aria-label',label);btn.setAttribute('aria-pressed',String(callbacks.selected?.date===date&&callbacks.selected?.minute===minute))
        btn.dataset.date=date;btn.dataset.minute=minute
        cell.append(btn)
      }else{
        const marker=el('span','×','calendar-marker');marker.setAttribute('role','img');marker.setAttribute('aria-label',label);marker.title=info.reason;cell.append(marker)
      }
    }
  }
  root.append(table)
}
