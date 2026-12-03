import {clockLabel,interval,timeOptions,scheduleLabel,deriveInterviewHours} from './hours.mjs'
import {legacyWeekly,weekdays} from './weekly-hours.mjs'

const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n}
const button=(text,cls)=>{const b=el('button',text,cls);b.type='button';return b}
const shortDays=[1,2,3,4,5,6,0]
const rangeChoices=(select,values)=>select.replaceChildren(...values.map(value=>new Option(clockLabel(value),String(value))))
const buffers=[0,30,60,90,120].map(value=>[value,value===0?'なし':value%60===0?(value/60)+'時間':value+'分'])
export function createHoursEditor(hours,business={},weekly=null,holidaysClosed=false){
  const schedule=structuredClone(weekly??legacyWeekly(hours,holidaysClosed))
  const defaultRange=schedule.days.flat()[0]??{start:1080,end:1440}
  const root=el('div',null,'stack hours-editor weekly-hours-editor')
  const hidden=el('input');hidden.type='hidden';hidden.name='weekly_schedule'
  const sync=()=>{hidden.value=JSON.stringify(schedule)}
  root.append(el('p','曜日ごとに受付時間を指定します。休みの日はチェックするだけ。24:00以降は翌日（26:30＝翌2:30）です。','field-hint'),hidden)
  const renderDayRows=[]
  function rangeEditor(label,values,update,{closedToggle=false,defaultRange={start:1080,end:1440},showAdd=true}={}){
    const group=el('div',null,'weekly-hours-row')
    const header=el('div',null,'weekly-hours-row-header')
    header.append(el('strong',label))
    let closed=closedToggle&&!values.length
    let ranges=values.length?structuredClone(values):[structuredClone(defaultRange)]
    const items=el('div',null,'weekly-hours-ranges')
    const actions=el('div',null,'weekly-hours-actions')
    const add=button('＋ 時間帯','weekly-add')
    const check=el('input')
    check.type='checkbox';check.className='inline-check';check.checked=closed
    if(closedToggle){const l=el('label','休み','weekly-check');l.prepend(check);header.append(l)}
    if(showAdd)actions.append(add)
    group.append(header,items,actions)
    function changed(){
      add.disabled=closed||ranges.length>=6
      update(closed?[]:structuredClone(ranges));sync()
    }
    function render(){
      items.replaceChildren();items.hidden=closed;actions.hidden=closed
      ranges.forEach((range,index)=>{
        const row=el('div',null,'weekly-hours-range')
        const start=el('select'),end=el('select')
        start.setAttribute('aria-label',label+' 開始 '+(index+1));end.setAttribute('aria-label',label+' 終了 '+(index+1))
        rangeChoices(start,timeOptions(0,2850,true));start.value=String(range.start)
        function ends(preferred){const options=timeOptions(range.start+interval,Math.min(2880,range.start+1440),true);rangeChoices(end,options);range.end=options.includes(preferred)?preferred:options[0];end.value=String(range.end)}
        ends(range.end)
        start.onchange=()=>{range.start=Number(start.value);ends(range.end);changed()}
        end.onchange=()=>{range.end=Number(end.value);changed()}
        const remove=button('削除','weekly-remove');remove.setAttribute('aria-label',label+' 時間帯'+(index+1)+'を削除')
        remove.disabled=ranges.length<=1;remove.onclick=()=>{ranges.splice(index,1);render();changed()}
        row.append(start,el('span','〜'),end,remove);items.append(row)
      })
      changed()
    }
    check.onchange=()=>{closed=check.checked;render()}
    add.onclick=()=>{
      const last=Math.max(...ranges.map(r=>r.end))
      let start=last<2880?last:0
      if(start===0&&ranges.some(r=>r.start===0))return
      ranges.push({start,end:Math.min(start+60,2880)});render()
    }
    render()
    return {group,set:(next)=>{ranges=structuredClone(next);closed=closedToggle&&!ranges.length;if(closed)ranges=[structuredClone(defaultRange)];check.checked=closed;render()},state:()=>closed}
  }
  for(const day of shortDays){
    const row=rangeEditor(weekdays[day]+'曜日',schedule.days[day],v=>schedule.days[day]=v,{closedToggle:true,defaultRange})
    renderDayRows.push(row);root.append(row.group)
  }
  const bulk=el('details',null,'weekly-bulk');bulk.append(el('summary','営業時間から一括設定（任意）'))
  const bulkFields=el('div',null,'stack')
  const field=(label,name,choices)=>{
    const l=el('label',label,'field'),s=el('select');s.name=name
    s.replaceChildren(...choices.map(([v,t])=>new Option(t,String(v))));l.append(s);return [l,s]
  }
  const timeChoices=values=>values.map(v=>[v,scheduleLabel(v)])
  const [openLabel,open]=field('開店時間','business_open',[['','選択'],...timeChoices(timeOptions(0,1440))])
  const [closeLabel,close]=field('閉店時間','business_close',[])
  const [beforeLabel,before]=field('開店前の受付時間','before_open',buffers)
  const [afterLabel,after]=field('閉店後の受付時間','after_close',buffers)
  const fields=(...nodes)=>{const row=el('div',null,'time-fields');row.append(...nodes);return row}
  open.value=business.open==null?'':String(business.open);before.value=String(business.before??60);after.value=String(business.after??60)
  const preview=el('p','','interview-hours-preview'),apply=button('受付中の曜日に一括反映')
  const selectedRange=()=>open.value!==''&&close.value!==''?deriveInterviewHours({open:Number(open.value),close:Number(close.value),before:Number(before.value),after:Number(after.value)}):null
  function updateBulk(){const w=selectedRange();apply.disabled=!w;preview.textContent=w?'面接受付時間（自動）：'+scheduleLabel(w.start)+'〜'+scheduleLabel(w.end):'開店・閉店時間を選択してください。'}
  function closeOptions(preferred){const values=open.value===''?[]:timeOptions(Number(open.value)+interval,Number(open.value)+1440,true);close.replaceChildren(new Option('選択',''),...timeChoices(values).map(([v,t])=>new Option(t,String(v))));close.value=values.includes(Number(preferred))?String(preferred):'';close.disabled=!values.length;updateBulk()}
  closeOptions(business.close);open.onchange=()=>closeOptions(close.value);close.onchange=before.onchange=after.onchange=updateBulk
  apply.onclick=()=>{const range=selectedRange();if(range)for(const row of renderDayRows)if(!row.state())row.set([range]);sync()}
  bulkFields.append(el('p','営業時間の前後に余裕を追加して、休みではない曜日の時間帯をまとめて変更します。','field-hint'),fields(openLabel,closeLabel),fields(beforeLabel,afterLabel),preview,apply)
  bulk.append(bulkFields);root.append(bulk)
  const holidayBox=el('section',null,'weekly-setting stack');holidayBox.append(el('h3','日本の祝日の受付時間'))
  const holidayLabel=el('label','祝日の扱い','field'),holiday=el('select')
  holiday.replaceChildren(new Option('曜日どおりに受付','normal'),new Option('祝日は受付不可','closed'),new Option('祝日専用の時間帯を設定','custom'));holiday.value=schedule.holiday.mode;holidayLabel.append(holiday)
  const holidayEditor=rangeEditor('祝日',schedule.holiday.windows.length?schedule.holiday.windows:[defaultRange],v=>schedule.holiday.windows=v)
  function syncHoliday(){schedule.holiday.mode=holiday.value;holidayEditor.group.hidden=holiday.value!=='custom';sync()}
  holiday.onchange=syncHoliday;syncHoliday()
  holidayBox.append(holidayLabel,holidayEditor.group,el('p','内閣府の公式祝日・振替休日データを毎日照合します。祝日は営業日単位で判定します。例：祝日前日18:00〜26:00なら翌2:00まで受付可能。祝日当日の営業枠は深夜分も受付不可です。','field-hint'))
  root.append(holidayBox)
  const breaksBox=el('section',null,'weekly-setting stack'),breakLabel=el('label','休憩時間を設定する','weekly-check'),breakCheck=el('input')
  breakCheck.type='checkbox';breakCheck.className='inline-check';breakCheck.checked=schedule.breaks.length>0
  breakLabel.prepend(breakCheck)
  let breakValues=structuredClone(schedule.breaks)
  const breaks=rangeEditor('休憩',breakValues.length?breakValues:[{start:720,end:780}],v=>{breakValues=v;schedule.breaks=breakCheck.checked?v:[]})
  function syncBreak(){breaks.group.hidden=!breakCheck.checked;schedule.breaks=breakCheck.checked?breakValues:[];sync()}
  breakCheck.onchange=syncBreak;syncBreak()
  breaksBox.append(breakLabel,breaks.group,el('p','全曜日共通。休憩と少しでも重なる面談枠は受付不可になります。','field-hint'))
  root.append(breaksBox)
  sync()
  return root
}
export function hoursPayload(fields,revision,holidays){
  if(fields.weekly_schedule){
    const schedule=JSON.parse(fields.weekly_schedule)
    if(schedule.holiday.mode!=='custom')schedule.holiday.windows=[]
    for(const ranges of [...schedule.days,schedule.holiday.windows,schedule.breaks]){
      ranges.sort((a,b)=>a.start-b.start)
      if(ranges.some((r,i)=>i>0&&r.start<ranges[i-1].end))throw new Error('同じ日の時間帯が重なっています。開始・終了を調整してください。')
    }
    if(schedule.days.some((ranges,day)=>ranges.some(r=>schedule.days[(day+1)%7].some(n=>r.end>n.start+1440&&r.start<n.end+1440))))throw new Error('深夜の時間帯が翌曜日の受付時間と重なっています。')
    const business=fields.business_open&&fields.business_close?{open:Number(fields.business_open),close:Number(fields.business_close),before:Number(fields.before_open??60),after:Number(fields.after_close??60)}:undefined
    return {mode:'weekly',revision,schedule,...(business?{business}:{})}
  }
  // Backward compatibility for older integration clients.
  const mode=fields.hours_mode==='business'?'business':'manual'
  const a=fields.business_open,b=fields.business_close
  const business=a!==undefined&&a!==''&&b!==undefined&&b!==''?{open:Number(a),close:Number(b),before:Number(fields.before_open??60),after:Number(fields.after_close??60)}:undefined
  const common={revision,...(holidays===undefined?{}:{holidays_closed:holidays})}
  if(mode==='business'){
    if(!business)throw new Error('営業時間の開店・閉店時刻を指定してください。')
    return {...common,mode,business}
  }
  return {...common,mode,start:Number(fields.start),end:Number(fields.end),...(business?{business}: {})}
}
export function configureHours(form,hours,business,weekly,closed){
  form.querySelector('.hours-editor-host').replaceChildren(createHoursEditor(hours,business??{},weekly,closed))
}
