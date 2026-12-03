import {jsonFetch,apiError} from '/static/api-client.mjs'
import {workspacePath,scopeWorkspaceLinks,rememberReturnWorkspace} from '/static/workspace-path.mjs'
import {formatAppointment} from './calendar.mjs'
import {localInstant,localPart} from '../studio/engine.mjs'
import {clockLabel, timeOptions, interval,scheduleLabel,scheduleDateTime,shiftDay} from './hours.mjs'
import {validStartTimes} from './weekly-hours.mjs'
import {configureHours,hoursPayload} from './hours-form.mjs'
import {drawAvailability} from './availability.mjs'
import {configureBatch,slotReasons} from './batch.mjs'
import {drawStaffWeek,mondayOf} from './staff-week.mjs'
import {mountHistory,visibilityEditor,bookingEditor} from './change-history.mjs'
scopeWorkspaceLinks()

const $=value=>document.querySelector(value)
let stores,selected,requestNumber=0
const form=$('#new-slot')
const hoursForm=$('#interview-hours')
const batchForm=$('#batch-form')
const initialQuery=new URLSearchParams(location.search)
let focusSlot=initialQuery.get('slot')
let currentWeek=initialQuery.get('week')??'current',activeCell=null,detailIds=null
$('#interviews-today').checked=initialQuery.get('today')==='1'
function notice(text){$('#notice').textContent=text;$('#notice').hidden=!text}
function el(tag,text){const node=document.createElement(tag);node.textContent=text;return node}
async function api(path,method='GET',body,key){
  const response=await jsonFetch(workspacePath('/api/v1'+path),{method,headers:{
    ...(body?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{}),
  },body:body?JSON.stringify(body):undefined})
  const result=await response.json()
  if(!response.ok)throw apiError(response,result,'操作できませんでした。')
  return result
}
const path=store=>'/stores/'+store.id+'/interviews'
function drawHosts(root,hosts,store,refresh){
  const box=el('section','')
  box.className='box stack'
  box.append(el('h2','面談担当者'))
  for(const host of [null,...hosts]){
    const details=el('details','')
    details.append(el('summary',host?host.name+(host.active?'':'（停止中）'):'担当者を追加'))
    const editor=el('form','')
    editor.className='stack'
    const name=el('input',''),calendar=el('input',''),active=el('input','')
    name.required=true
    name.maxLength=80
    name.value=host?.name??''
    calendar.value=host?.calendar_id??''
    calendar.maxLength=250
    active.type='checkbox'
    active.checked=host?.active??true
    const nameLabel=el('label','担当者の表示名'),calendarLabel=el('label','共有GoogleカレンダーID（任意）')
    nameLabel.className=calendarLabel.className='field'
    nameLabel.append(name)
    calendarLabel.append(calendar)
    const activeLabel=el('label','面談担当として使う')
    activeLabel.prepend(active)
    const save=el('button','担当者を保存')
    save.className='primary'
    editor.append(nameLabel,calendarLabel,activeLabel,save)
    editor.onsubmit=async event=>{
      event.preventDefault()
      save.disabled=true
      try{
        await api(path(store)+'/hosts','PUT',{id:host?.id,revision:host?.revision,name:name.value,
          calendar_id:calendar.value.trim()||null,active:active.checked})
        await refresh('面談担当者を保存しました。')
      }catch(error){if(selected.id===store.id)notice(error.message)}finally{save.disabled=false}
    }
    details.append(editor)
    box.append(details)
  }
  root.append(box)
}
async function show(){
  const current=++requestNumber
  selected=stores.find(store=>store.id===$('#stores').value)
  if(!selected)throw new Error('採用を管理できる店舗がありません。')
  form.hidden=true
  $('#slot-batch').hidden=true
  hoursForm.hidden=true
  $('#staff-week').replaceChildren(el('p','面談枠を読み込んでいます…'))
  $('#interview-history').hidden=true;$('#interview-history').replaceChildren();$('#open-interview-history').disabled=true
  $('#slots').replaceChildren()
  $('#selected-slot-hint').hidden=true
  $('#interview-abuse').replaceChildren();$('#interview-abuse').hidden=true
  $('#slot-help').textContent=''
  $('#availability').replaceChildren()
  $('#interview-hosts').replaceChildren()
  $('#recurring-rules').replaceChildren()
  const store=selected
  const availabilityPath=path(store)+'/availability'
  const todayOnly=$('#interviews-today').checked
  const weekQuery=new URLSearchParams()
  if(!todayOnly){weekQuery.set('week',currentWeek);if(focusSlot)weekQuery.set('focus_slot',focusSlot)}
  const [overview,availability]=await Promise.all([api(path(store)+(weekQuery.size?'?'+weekQuery:'')),api(availabilityPath)])
  if(current!==requestNumber)return
  const {channels,slots,hours,business_hours,weekly_schedule,holiday_dates=[],today,civil_today,interviews_enabled,hosts,interviewers_enabled,holidays_closed,holiday_data,recurring=[],abuse=[],can_restrict=false}=overview
  if(!todayOnly){
    currentWeek=overview.week?.start??mondayOf(today)
    const url=new URL(location.href);url.searchParams.set('week',currentWeek);history.replaceState(null,'',url)
  }
  const historyView=mountHistory($('#interview-history'),{store,load:query=>api(path(store)+'/history'+(query.size?'?'+query:'')),active:()=>current===requestNumber,report:notice})
  $('#open-interview-history').disabled=false;$('#open-interview-history').onclick=()=>historyView.open()
  const refresh=async message=>{
    if(selected.id!==store.id)return
    await show()
    if(selected.id===store.id)notice(message)
  }
  const abusePanel=$('#interview-abuse')
  abusePanel.replaceChildren()
  abusePanel.hidden=abuse.length===0
  if(abuse.length){
    const title=document.createElement('h3');title.textContent='要確認：連続の日程変更・取消';abusePanel.append(title)
    const hint=document.createElement('p');hint.textContent='24時間内に3回以上の日程変更・取消があった応募者です。必要な場合のみ新規予約・変更を停止できます（取消は可能）。';abusePanel.append(hint)
    for(const user of abuse){
      const row=document.createElement('div');row.className='panel stack'
      const label=document.createElement('p');label.textContent=(user.name||'応募者')+' / '+user.channel_label+' / 24時間内 '+user.changes+'回'+(user.blocked_at?' / 予約停止中':'')
      row.append(label)
      if(can_restrict){
        const button=document.createElement('button');button.type='button';button.textContent=user.blocked_at?'予約制限を解除する':'新規予約・変更を停止する'
        button.onclick=async()=>{if(!confirm(user.blocked_at?'予約制限を解除しますか？':'この応募者の新規予約・日程変更を停止しますか？'))return
          button.disabled=true
          try{await api(path(store)+'/restrictions/'+encodeURIComponent(user.channel_id),'POST',{applicant:user.applicant_key,blocked:!user.blocked_at});await refresh('予約制限を更新しました。')}catch(e){notice(e.message);button.disabled=false}}
        row.append(button)
      }
      abusePanel.append(row)
    }
  }
  if(interviewers_enabled)drawHosts($('#interview-hosts'),hosts,store,refresh)
  $('#host-field').hidden=!interviewers_enabled
  form.elements.host.replaceChildren(new Option('店舗共通',''),...hosts.filter(host=>host.active).map(host=>new Option(host.name,host.id)))
  drawAvailability($('#availability'),{...availability,interviews_enabled},store.timezone,{
    localInstant,report:message=>{
      if(selected.id===store.id)notice(message)
    },
    connectEvents:async()=>{
      const result=await api(availabilityPath+'/google/events','POST',{})
      if(current===requestNumber){rememberReturnWorkspace('google',store.id);location.assign(result.url)}
    },
    connect:async calendar_id=>{
      const result=await api(availabilityPath+'/google','POST',{calendar_id})
      if(current===requestNumber){
        rememberReturnWorkspace('google',store.id)
        location.assign(result.url)
      }
    },
    discoverShared:async()=>{
      const result=await api(availabilityPath+'/google/discover','POST',{})
      if(current===requestNumber){
        rememberReturnWorkspace('google',store.id)
        location.assign(result.url)
      }
    },
    issueCalendarRequest:async input=>api(availabilityPath+'/google/request','POST',input),
    revokeCalendarRequest:async()=>api(availabilityPath+'/google/request','DELETE',{}),
    reloadCalendarRequest:async()=>{const state=await api(availabilityPath);if(state.calendar_request?.status==='completed')await refresh('Googleカレンダー連携が完了しました。');return state.calendar_request},
    connectShared:async calendar_id=>{
      await api(availabilityPath+'/google/shared','POST',{calendar_id})
      await refresh('Googleカレンダーの共有と空き時間を確認しました。')
    },
    enableSharedWrite:async()=>{
      await api(availabilityPath+'/google/shared/write','POST',{})
      await refresh('Googleへの面談予定登録を有効にしました。確定済みの予約も順次反映されます。')
    },
    saveTitle:async include_name=>{
      await api(availabilityPath+'/google/title','POST',{include_name})
      await refresh('Googleカレンダーの表示名を保存しました。今後の確定予約にも順次反映します。')
    },
    disconnect:async()=>{
      await api(availabilityPath+'/google','DELETE',{})
      await refresh('Googleカレンダーとの連携を解除しました。')
    },
    retryWrites:async()=>{
      await api(path(store)+'/calendar-sync','POST',{})
      await refresh('Googleカレンダーへの反映を待ち行列に登録しました。')
    },
    add:async input=>{
      const result=await api(availabilityPath+'/blocks','POST',input,crypto.randomUUID())
      const info=result.confirmed?' 確定済みの面談 '+result.confirmed+'件と重なっています。必要に応じて応募者と調整してください。':''
      await refresh('受付停止時間を追加しました。'+info)
    },
    remove:async id=>{
      await api(availabilityPath+'/blocks/'+id,'DELETE',{})
      await refresh('受付停止時間を解除しました。')
    },
  })
  configureHours(hoursForm,hours,business_hours,weekly_schedule,holidays_closed)
  const holidayStatus=$('#holiday-data-status')
  if(holidayStatus&&holiday_data){
    const fmt=new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
    const checked=holiday_data.last_success_at?'最終照合：'+fmt.format(new Date(holiday_data.last_success_at)):'初期収録データを使用中'
    holidayStatus.textContent='内閣府公式データ · '+checked+' · '+holiday_data.through_year+'年まで'+(holiday_data.last_error?' · 最新の取得に失敗（保存済みデータを継続）':'')
  }
  hoursForm.hidden=!interviews_enabled
  hoursForm.onsubmit=async event=>{
    event.preventDefault()
    const button=hoursForm.querySelector('button[type=submit]')
    button.disabled=true
    try{
      const fields=Object.fromEntries(new FormData(hoursForm))
      await api(path(store)+'/hours','PATCH',hoursPayload(fields,hours.revision))
      if(selected.id===store.id)await show()
      notice('受付時間を保存しました。')
    }catch(error){notice(error.message)}finally{button.disabled=false}
  }
  const {date,minutes,time}=form.elements
  date.min=today;date.max=shiftDay(today,90)
  $('#slot-day-hint').hidden=hours.end<=1440
  $('#batch-day-hint').hidden=hours.end<=1440
  const updateTimes=()=>{
    const last=hours.end-Number(minutes.value)
    const chosen=time.value
    const day=date.value||today
    const options=weekly_schedule?validStartTimes(weekly_schedule,day,Number(minutes.value),holiday_dates.includes(day)):holidays_closed&&holiday_dates.includes(day)||last<hours.start?[]:timeOptions(hours.start,last,true)
    time.replaceChildren(new Option('開始時刻を選択',''),...options.map(value=>new Option(scheduleLabel(value),clockLabel(value))))
    if(options.some(value=>clockLabel(value)===chosen))time.value=chosen
  }
  const selectedLength=minutes.value
  minutes.replaceChildren(...timeOptions(interval,Math.min(180,hours.end-hours.start),true)
    .map(value=>new Option(value+'分',String(value))))
  if(Array.from(minutes.options).some(option=>option.value===selectedLength))minutes.value=selectedLength
  const syncSelection=()=>{updateTimes();$('#selected-slot-hint').hidden=true}
  minutes.onchange=syncSelection
  date.onchange=syncSelection
  time.onchange=()=>{$('#selected-slot-hint').hidden=true}
  updateTimes()
  form.elements.channel.replaceChildren(...channels.map(channel=>new Option(channel.label,channel.id)))
  form.hidden=!interviews_enabled||!channels.length
  $('#slot-batch').hidden=form.hidden
  const weekday=['日','月','火','水','木','金','土']
  for(const rule of recurring.filter(rule=>rule.enabled)){
    const card=el('div','');card.className='interview-recurring-card stack'
    card.append(el('strong','終了日なし・自動追加中 · '+rule.channel_label),
      el('p',rule.weekdays.map(day=>weekday[day]).join('・')+'曜日 '+(rule.use_weekly_schedule?'曜日別の受付時間':clockLabel(rule.start_minute)+'〜'+clockLabel(rule.end_minute))+' · '+rule.minutes+'分'),
      el('p','次の確認対象日：'+rule.next_day+' · '+({ready:'稼働中',google_unavailable:'Googleカレンダー確認待ち',holiday_unavailable:'祝日情報確認待ち',settings_changed:'受付時間・担当者などの設定をご確認ください',error:'確認待ち'}[rule.last_status]??'確認待ち')))
    const stop=el('button','自動追加を停止');stop.type='button'
    stop.onclick=async()=>{
      if(!confirm('今後の面談枠の自動追加を停止します。公開済み枠と確定予約は残ります。よろしいですか？'))return
      stop.disabled=true
      try{await api(path(store)+'/recurring/'+rule.channel_id+'/stop','POST',{revision:rule.revision});await refresh('自動追加を停止しました。公開済み枠・確定予約は維持されています。')}
      catch(error){notice(error.message)}finally{stop.disabled=false}
    }
    card.append(stop);$('#recurring-rules').append(card)
  }
  if(!form.hidden)configureBatch(batchForm,$('#batch-preview'),store,{today,channels,hosts,hours,weekly_schedule,interviewers_enabled},{
    request:(endpoint,body,key)=>api(path(store)+endpoint,'POST',body,key),
    active:()=>current===requestNumber,report:notice,refresh,
  })
  $('#slot-help').textContent=!interviews_enabled?'この店舗では面談予約の新規受付を停止しています。':
    channels.length?'':'先に採用用または兼用の公式アカウントを登録してください。'
  let calendarOverview=overview, calendarAvailability=availability
  let visible=todayOnly?slots.filter(slot=>slot.booking_id&&localPart(Date.parse(slot.starts_at),store.timezone).date===(civil_today??today)):slots
  const records=$('#week-records'),reset=$('#week-records-reset'),recordsSummary=$('#week-records-summary')
  const showRecords=(items,selectedDetail=false)=>{
    recordsSummary.textContent=selectedDetail?'選択した面談枠（'+items.length+'件）':(todayOnly?'今日の予約':'この週の登録枠・予約一覧')+'（'+items.length+'件）'
    reset.hidden=!selectedDetail
    if(selectedDetail||todayOnly)records.open=true
    $('#slots').replaceChildren(...items.map(slot=>{
    const section=el('article','');section.className='record stack'
    section.id='slot-'+slot.id
    section.tabIndex=-1
    const stopped=(calendarOverview.week?.local_blocks??calendarAvailability.blocks).some(block=>Date.parse(slot.starts_at)<Date.parse(block.ends_at)&&
      Date.parse(slot.ends_at)>Date.parse(block.starts_at))
    section.append(el('strong',formatAppointment(slot,store.timezone)),
      el('p',(slot.method==='online'?'オンライン':'対面')+' · '+slot.channel_label+' · '+
      (Date.parse(slot.starts_at)<=Date.now()&&!slot.booking_id?'受付終了':slot.holiday_status?slotReasons[slot.holiday_status]:stopped?'受付停止中':slot.in_hours?(slot.published?'公開中':'非公開'):'受付時間外')+
      (slot.line_disconnected_at?' · LINE連携解除済み':'')+
      (slot.applicant_name?' · 予約済み '+slot.applicant_name+' さん':'')+
      (slot.arrival_confirmed_at?' · LINEで事前確認済み':'')+
      (slot.host_unavailable?' · 面談担当者が無効':'')+
      (slot.google_status?' · '+slotReasons[slot.google_status]:'')))
    if(slot.guest_email)section.append(el('p','連絡先 '+slot.guest_email))
    if(slot.host_name)section.append(el('p','担当 '+slot.host_name))
    if(can_restrict&&slot.applicant_key&&slot.booking_id){
      const blocked=!!slot.applicant_blocked_at,button=el('button',blocked?'予約制限を解除する':'新規予約・変更を停止する')
      button.type='button'
      button.onclick=async()=>{
        if(!confirm(blocked?'この応募者の制限を解除しますか？':'この応募者の新規予約・変更を停止しますか？（取消は可能）'))return
        button.disabled=true
        try{await api(path(store)+'/restrictions/'+slot.channel_id,'POST',{applicant:slot.applicant_key,blocked:!blocked});await refresh('予約制限を更新しました。')}catch(e){notice(e.message);button.disabled=false}
      }
      section.append(button)
    }
    if(slot.calendar_status)section.append(el('p','Googleカレンダー '+({queued:'反映待ち',synced:'反映済み',failed:'反映できませんでした'}[slot.calendar_status])+
      (slot.calendar_error?' · '+slot.calendar_error:'')))
    else if(slot.booking_id&&calendarAvailability.google.connected&&calendarAvailability.google_enabled!==false){
      section.append(el('p',calendarAvailability.google_write_enabled&&calendarAvailability.google_write_granted?'Googleカレンダー 未反映 · 予定の反映を再試行できます。':'Googleカレンダー 未反映 · 予約の自動登録を有効にしてください。'))
    }
    const historyButton=el('button',slot.booking_id?'この予約の変更履歴':'この枠の変更履歴')
    historyButton.type='button';historyButton.onclick=()=>historyView.open(slot.booking_id?{booking:slot.booking_id}:{slot:slot.id})
    section.append(historyButton)
    if(slot.booking_id){
      const slotHistory=el('button','この枠の公開履歴');slotHistory.type='button';slotHistory.onclick=()=>historyView.open({slot:slot.id});section.append(slotHistory)
      if(slot.booking_revision&&!slot.line_disconnected_at&&Date.parse(slot.starts_at)>Date.now()){
        section.append(bookingEditor(slot,{store,today,active:()=>current===requestNumber,report:notice,
          load:day=>api(path(store)+'?'+new URLSearchParams({week:day})),
          save:async input=>{
            const changed=await api(path(store)+'/bookings/'+slot.booking_id,'PATCH',input)
            if(current!==requestNumber)return
            focusSlot=input.action==='reschedule'?changed.slot_id:slot.id;detailIds=null;activeCell=null
            $('#interviews-today').checked=false
            const url=new URL(location.href);url.searchParams.delete('today');history.replaceState(null,'',url)
            await refresh(input.action==='reschedule'?'予約日時を変更し、変更履歴を保存しました。':'予約を取り消し、変更履歴を保存しました。')
            if(selected.id===store.id)$('#open-interview-history').click()
          }}))
      }
    }
    if(!slot.line_disconnected_at&&Date.parse(slot.starts_at)>Date.now()&&(slot.published||(slot.method==='onsite'&&slot.in_hours&&!slot.host_unavailable&&!slot.holiday_status&&interviews_enabled))){
      section.append(visibilityEditor(slot,{active:()=>current===requestNumber,report:notice,save:async input=>{
        await api(path(store)+'/slots/'+slot.id,'PATCH',input)
        if(current===requestNumber)await refresh('公開状態を変更しました。')
      }}))
    }
    return section
  }))
    if(!items.length)$('#slots').append(el('p',todayOnly?'今日の予約はありません。':'この週に登録済みの面談枠はありません。'))
  }
  const revealRecords=(items)=>{
    detailIds=items.map(s=>s.id);showRecords(items,true)
    const first=document.getElementById('slot-'+items[0].id);first?.focus({preventScroll:true});records.scrollIntoView({block:'start',behavior:'smooth'})
  }
  reset.onclick=()=>{detailIds=null;activeCell=null;showRecords(visible);for(const b of $('#staff-week').querySelectorAll('[aria-pressed=true]'))b.setAttribute('aria-pressed','false')}
  $('#staff-week').hidden=todayOnly
  let navGeneration=0
  const renderWeek=()=>drawStaffWeek($('#staff-week'),calendarOverview,calendarAvailability,{
      selected:activeCell,
      navigate:async week=>{
        if(current!==requestNumber)return
        const navigation=++navGeneration
        activeCell=null;detailIds=null;focusSlot=null;records.open=false
        for(const control of $('#staff-week').querySelectorAll('.staff-weekbar button'))control.disabled=true
        $('#staff-week').setAttribute('aria-busy','true')
        try{
          const [next,latestAvailability]=await Promise.all([api(path(store)+'?'+new URLSearchParams({week})),api(availabilityPath)])
          if(current!==requestNumber||navigation!==navGeneration)return
          // A weekly lookup is read-only; preserve in-progress editor fields.
          // Reload all settings only if another operator changed the saved hours.
          currentWeek=next.week?.start??(week==='current'?mondayOf(next.today):week)
          if(next.hours.revision!==hours.revision||next.interviews_enabled!==interviews_enabled||JSON.stringify(next.channels)!==JSON.stringify(channels)||JSON.stringify(next.hosts)!==JSON.stringify(hosts)){await show();notice('受付時間が更新されたため、最新の設定を表示しました。');return}
          calendarOverview=next.week?next:{...next,week:{start:currentWeek,earliest:mondayOf(shiftDay(next.today,-90)),latest:mondayOf(shiftDay(next.today,90)),google_status:'not_required',google_busy:[]}}
          calendarAvailability=latestAvailability;visible=next.slots
          renderWeek();showRecords(visible)
          const url=new URL(location.href);url.searchParams.set('week',currentWeek);history.replaceState(null,'',url)
        }catch(e){if(current===requestNumber){notice(e.message);renderWeek()}}
        finally{if(current===requestNumber)$('#staff-week').removeAttribute('aria-busy')}
      },
      create:(day,minute)=>{
        activeCell={date:day,minute};detailIds=null;records.open=false;showRecords(visible)
        if(form.hidden)return
        date.value=day
        if(Array.from(minutes.options).some(o=>o.value==='30'))minutes.value='30'
        updateTimes();time.value=clockLabel(minute)
        if(!time.value){notice('受付時間が変更されました。日時を選び直してください。');return}
        const hint=$('#selected-slot-hint')
        hint.textContent='選択中：'+day+' '+scheduleLabel(minute)+'（所要時間・会場を設定して登録）';hint.hidden=false
        $('#single-slot-panel').scrollIntoView({block:'start',behavior:'smooth'});form.elements.instructions.focus({preventScroll:true})
      },
      batch:(first,last)=>{
        if(batchForm.hidden||$('#slot-batch').hidden)return
        const firstDay=first<today?today:first,lastDay=last>shiftDay(today,90)?shiftDay(today,90):last
        batchForm.elements.repeat_forever.checked=false
        batchForm.elements.first_day.value=firstDay;batchForm.elements.last_day.value=lastDay
        batchForm.dispatchEvent(new Event('input',{bubbles:true}))
        $('#slot-batch').scrollIntoView({block:'start',behavior:'smooth'})
        batchForm.elements.channel.focus({preventScroll:true})
      },
      select:(items,info)=>{activeCell={date:info.date,minute:info.minute};revealRecords(items)},
    })
  if(!todayOnly)renderWeek()
  else{records.open=true;detailIds=null;activeCell=null}
  if(focusSlot){
    const target=visible.find(s=>s.id===focusSlot)
    if(target)revealRecords([target])
    else{showRecords(visible);notice('指定された面談枠はこの店舗に表示できません。')}
  }else if(detailIds?.length){
    const items=visible.filter(s=>detailIds.includes(s.id))
    if(items.length)showRecords(items,true)
    else{detailIds=null;showRecords(visible)}
  }else showRecords(visible)
  focusSlot=null
  const clean=new URL(location.href);clean.searchParams.delete('slot');history.replaceState(null,'',clean)
}
let pendingKey,pendingInput
form.onsubmit=async event=>{
  event.preventDefault()
  const data=new FormData(form),store=selected,button=form.querySelector('button')
  button.disabled=true
  try{
    const [hour,minute]=String(data.get('time')).split(':').map(Number)
    const start=localInstant(scheduleDateTime(String(data.get('date')),hour*60+minute),store.timezone)
    if(start===null)throw new Error('店舗のタイムゾーンで有効な日時を指定してください。')
    const settings={channel:data.get('channel'),starts_at:new Date(start).toISOString(),
      ends_at:new Date(start+Number(data.get('minutes'))*60000).toISOString(),
      instructions:data.get('instructions'),published:data.get('published')==='on',host_id:data.get('host')||null}
    const fingerprint=JSON.stringify([store.id,settings])
    if(fingerprint!==pendingInput){pendingInput=fingerprint;pendingKey=crypto.randomUUID()}
    const created=await api(path(store)+'/slots','POST',settings,pendingKey)
    if(selected.id===store.id){
      pendingInput=null
      currentWeek=mondayOf(String(data.get('date')));focusSlot=created.id;detailIds=null;activeCell=null
      $('#interviews-today').checked=false
      const url=new URL(location.href);url.searchParams.delete('today');history.replaceState(null,'',url)
      form.reset()
      await show()
      if(selected.id===store.id)notice('面談枠を登録しました。')
    }
  }catch(error){if(selected.id===store.id)notice(error.message)}finally{button.disabled=false}
}
try{
  const session=await api('/session')
  if(session.actor.agency){
    $('#back-to-operations').hidden=true
    $('#recruitment-operations').textContent='採用LINEの受信箱・通知履歴'
  }
  if(!['admin','manager','recruiter'].includes(session.actor.role))throw new Error('採用担当の権限が必要です。')
  stores=session.stores
  $('#stores').append(...stores.map(store=>new Option(store.name,store.id)))
  const query=new URLSearchParams(location.search)
  if(stores.some(store=>store.id===query.get('store')))$('#stores').value=query.get('store')
  function storeNavigation(){
    const store=$('#stores').value
    $('#back-to-admin').href=workspacePath('/staff/'+(store?'?store='+encodeURIComponent(store):''))
    $('#back-to-operations').href=workspacePath('/operations/'+(store?'?store='+encodeURIComponent(store):''))
    $('#recruitment-operations').href=workspacePath('/workflows/?'+new URLSearchParams({store,use:'recruitment'}))
    const url=new URL(location.href)
    if(store)url.searchParams.set('store',store)
    else url.searchParams.delete('store')
    url.searchParams.delete('google')
    history.replaceState(null,'',url)
  }
  storeNavigation()
  $('#interviews-today').onchange=()=>{currentWeek='current';activeCell=null;detailIds=null;focusSlot=null;const url=new URL(location.href);if($('#interviews-today').checked)url.searchParams.set('today','1');else url.searchParams.delete('today');history.replaceState(null,'',url);show().catch(error=>notice(error.message))}
  $('#stores').onchange=async()=>{
    storeNavigation()
    const store=$('#stores').value
    form.reset()
    batchForm.reset()
    pendingInput=null;currentWeek='current';activeCell=null;detailIds=null;focusSlot=null;$('#week-records').open=false
    notice('')
    try{await show()}catch(error){if($('#stores').value===store)notice(error.message)}
  }
  await show()
  if(session.actor.platform)(await import('/static/tour.mjs')).mountTour('interview')
  if(['#availability','#slot-batch','#interview-hours'].includes(location.hash))document.querySelector(location.hash)?.scrollIntoView({block:'start'})
  if(query.get('google')==='connected'&&selected.id===query.get('store'))notice('Googleカレンダーの空き状況を確認できました。')
}catch(error){notice(error.message)}
