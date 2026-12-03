import {formatAppointment} from './calendar.mjs'
import {clockLabel,interval,timeOptions,scheduleLabel} from './hours.mjs'

export const slotReasons={past:'受付終了',reserved:'予約済み',published:'公開済み',blocked:'受付停止',
  unpublished:'非公開の登録済み枠',holiday:'祝日・休日（受付不可）',holiday_unavailable:'祝日情報を確認できません',
  google_busy:'Google予定と重複',google_unavailable:'Googleカレンダーを確認できません'}
const addDays=(date,days)=>new Date(Date.parse(date+'T00:00:00Z')+days*86400000).toISOString().slice(0,10)
const make=(tag,text='')=>{
  const node=document.createElement(tag)
  node.textContent=text
  return node
}

export function configureBatch(form,preview,store,settings,{request,active,report,refresh}){
  const {today,channels,hosts,hours,weekly_schedule}=settings
  const {first_day,last_day,channel,host,start,end,minutes,repeat_forever,use_weekly_schedule}=form.elements
  const recurringSummary=form.querySelector('#recurring-summary')
  preview.replaceChildren()
  const options=(select,values,label)=>select.replaceChildren(...values.map(value=>new Option(label(value),value)))
  channel.replaceChildren(...channels.map(item=>new Option(item.label,item.id)))
  host.replaceChildren(new Option('店舗共通',''),...hosts.filter(item=>item.active).map(item=>new Option(item.name,item.id)))
  host.closest('label').hidden=!settings.interviewers_enabled
  options(start,timeOptions(hours.start,hours.end-interval,true),scheduleLabel)
  options(end,timeOptions(hours.start+interval,hours.end,true),scheduleLabel)
  end.value=String(Math.min(hours.end,hours.start+1440))
  const useWeekly=form.querySelector('#weekly-batch-mode'),timeFields=form.querySelector('#batch-time-fields')
  useWeekly.hidden=!weekly_schedule;use_weekly_schedule.checked=!!weekly_schedule
  if(weekly_schedule)for(const check of form.querySelectorAll('input[name=weekday]'))check.checked=true
  else for(const check of form.querySelectorAll('input[name=weekday]'))check.checked=Number(check.value)>=1&&Number(check.value)<=5
  const syncWeekly=()=>{timeFields.hidden=use_weekly_schedule.checked;start.disabled=end.disabled=use_weekly_schedule.checked}
  syncWeekly()
  options(minutes,timeOptions(interval,Math.min(180,hours.end-hours.start),true),value=>value+'分')
  first_day.min=last_day.min=today
  first_day.max=last_day.max=addDays(today,90)
  first_day.value=addDays(today,1)
  last_day.value=addDays(today,7)
  repeat_forever.checked=false
  function syncEndDate(){
    last_day.disabled=repeat_forever.checked;last_day.required=!repeat_forever.checked
    last_day.closest('label').hidden=repeat_forever.checked
    first_day.max=addDays(today,repeat_forever.checked?84:90)
    recurringSummary.hidden=!repeat_forever.checked
    recurringSummary.textContent=repeat_forever.checked?'終了日を指定する必要はありません。Google予定・受付停止・祝日設定・登録済み枠を照合して自動追加します。':''
  }
  syncEndDate()
  const selection=()=>{
    const fields=new FormData(form)
    return {channel:fields.get('channel'),host_id:fields.get('host')||null,
      first_day:fields.get('first_day'),last_day:repeat_forever.checked?addDays(fields.get('first_day'),6):fields.get('last_day'),weekdays:fields.getAll('weekday').map(Number),
      start:use_weekly_schedule.checked?0:Number(fields.get('start')),end:use_weekly_schedule.checked?1440:Number(fields.get('end')),minutes:Number(fields.get('minutes')),use_weekly_schedule:use_weekly_schedule.checked,
      instructions:fields.get('instructions'),repeat_forever:repeat_forever.checked}
  }
  form.oninput=()=>{syncEndDate();syncWeekly();preview.replaceChildren()}
  form.onsubmit=async event=>{
    event.preventDefault()
    const button=form.querySelector('button[type="submit"]')
    button.disabled=true
    preview.replaceChildren()
    try{
      const input=selection()
      const signature=JSON.stringify(input)
      const current=()=>active() && signature===JSON.stringify(selection())
      const plan=await request('/slots/batch/preview',input)
      if(!current())return
      const count=plan.slots.filter(slot=>slot.reason===null).length
      const list=make('ul')
      for(const slot of plan.slots){
        list.append(make('li',formatAppointment(slot,store.timezone)+' · '+(slotReasons[slot.reason]??'公開可')))
      }
      const details=make('details')
      details.append(make('summary','日時と判定理由を見る'),list)
      preview.append(make('p','公開できる枠 '+count+'件 · 対象外 '+(plan.slots.length-count)+'件'),details)
      if(input.repeat_forever&&plan.slots.some(slot=>['google_unavailable','holiday_unavailable'].includes(slot.reason))){
        preview.append(make('p','情報の照合ができないため自動追加を開始できません。接続を確認してください。'));return
      }
      if(!count&&!input.repeat_forever)return
      if(input.repeat_forever)preview.append(make('p','今週分を公開し、以降の枠は30日先まで順次自動追加します。'))
      const publish=make('button',input.repeat_forever?'終了日なしで自動追加を開始する':count+'枠を公開する')
      publish.type='button'
      publish.className='primary'
      const key=crypto.randomUUID()
      publish.onclick=async()=>{
        if(!current())return
        publish.disabled=true
        try{
          const result=await request('/slots/batch',{selection:input,preview:plan.preview},key)
          if(active())await refresh(result.published+'枠を公開しました。対象外 '+result.skipped+'件。'+(result.repeat_forever?' 終了日なしの自動追加を開始しました。':''))
        }catch(error){if(active())report(error.message)}
        finally{publish.disabled=false}
      }
      preview.append(publish)
    }catch(error){if(active())report(error.message)}
    finally{button.disabled=false}
  }
}
