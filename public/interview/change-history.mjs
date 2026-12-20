import {formatAppointment} from './calendar.mjs'
import {shiftDay,localTime} from './hours.mjs'

const el=(tag,text,cls)=>{const node=document.createElement(tag);if(text!=null)node.textContent=text;if(cls)node.className=cls;return node}
const btn=(text,onClick)=>{const b=el('button',text);b.type='button';b.onclick=onClick;return b}
const actionLabels={'interview.confirm':'予約確定','interview.reschedule':'日程変更','interview.cancel':'予約取消','interview.completed':'完了扱い','interview.slot.create':'面談枠の登録','interview.slot.visibility':'公開状態の変更'}
const stateLabels={published:'公開中',unpublished:'非公開',confirmed:'予約確定',cancelled:'取り消し',completed:'完了'}
const roleLabels={platform:'全体管理者',admin:'管理マスター',manager:'管理者',recruiter:'採用担当'}
const snapshot=(value,zone)=>value?formatAppointment(value,zone)+' · '+(stateLabels[value.status]??value.status)+(value.host_name?' · 担当 '+value.host_name:''):'記録なし・変更前なし'
const reasonField=(booking=false)=>{
 const label=el('label','変更理由（必須）','field'),field=el('textarea')
 field.name='reason';field.required=true;field.maxLength=200;field.rows=2
 field.placeholder='例：応募者から変更希望があったため'
 if(!booking){label.append(field);return {label,field}}
 const select=el('select');select.name='reason_choice';select.required=true
 const choices=['応募者の希望','店舗の都合','担当者の都合','日時の入力誤り','その他']
 select.append(new Option('理由を選択',''),...choices.map(x=>new Option(x,x)))
 field.rows=1;field.required=false;field.placeholder='補足（任意）';field.setAttribute('aria-label','変更理由の補足')
 select.onchange=()=>{
   field.required=select.value==='その他'
   field.placeholder=field.required?'理由を入力してください':'補足（任意）'
   field.maxLength=field.required?200:190
 }
 label.append(select,field)
 return {label,read:()=>{
   const extra=field.value.trim()
   if(!select.value||select.value==='その他'&&!extra){select.reportValidity();field.reportValidity();return ''}
   const text=select.value==='その他'?extra:select.value+(extra?'（'+extra+'）':'')
   return text.length<=200?text:''
 }}
}

export function mountHistory(panel,{store,load,active,report}){
 panel.hidden=true;panel.replaceChildren()
 let generation=0
 const stop=()=>{generation++;panel.hidden=true;panel.replaceChildren()}
 function open(filter={}){
   const run=++generation
   panel.hidden=false;panel.replaceChildren()
   const head=el('div',null,'history-head'),title=el('h3',filter.booking?'この予約の変更履歴':filter.slot?'この面談枠の変更履歴':'店舗の予約変更履歴')
   head.append(title,btn('閉じる',stop));panel.append(head)
   const list=el('div',null,'stack history-list'),message=el('p','変更履歴を読み込んでいます。','field-hint')
   panel.append(message,list)
   let next=null
   const more=btn('さらに履歴を表示',()=>fetchPage(next));more.hidden=true;panel.append(more)
   const current=()=>generation===run&&active()
   async function fetchPage(cursor){
     more.disabled=true
     try{
       const query=new URLSearchParams({...filter,...(cursor?{before:cursor}:{})})
       const result=await load(query)
       if(!current())return
       if(!cursor)list.replaceChildren()
       message.textContent=result.items.length?'最新順。過去のログに未記録の項目は「記録なし」と表示します。':'変更履歴はまだありません。'
       const time=new Intl.DateTimeFormat('ja-JP',{timeZone:store.timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'})
       for(const item of result.items){
         const article=el('article',null,'history-item stack')
         const top=el('div',null,'history-item-top'),stamp=el('time',time.format(new Date(item.occurred_at)));stamp.dateTime=item.occurred_at
         top.append(el('strong',actionLabels[item.operation]??'予約操作'),stamp)
         const operator=item.source==='staff'?'担当者：'+(item.operator??'不明')+(item.operator_role?'（'+(roleLabels[item.operator_role]??item.operator_role)+'）':''):
           item.source==='applicant_line'?'応募者本人（LINE）':item.source==='applicant_web'?'応募者本人（公開予約）':'システム処理'
         article.append(top,el('p',operator))
         if(item.applicant_name||item.channel_label)article.append(el('p',[item.applicant_name,item.channel_label].filter(Boolean).join(' · '),'field-hint'))
         const changes=el('div',null,'history-changes')
         const before=el('div'),after=el('div')
         before.append(el('small','変更前'),el('p',snapshot(item.before,store.timezone)))
         after.append(el('small','変更後'),el('p',snapshot(item.after,store.timezone)))
         changes.append(before,el('span','→','history-arrow'),after)
         article.append(changes,el('p','理由：'+(item.reason??(item.source.startsWith('applicant_')?'本人による操作（理由の入力なし）':'記録なし（旧仕様）')),'history-reason'))
         list.append(article)
       }
       next=result.next;more.hidden=!next
     }catch(error){if(current()){message.textContent='変更履歴を取得できませんでした。';report(error.message)}}
     finally{if(current())more.disabled=false}
   }
   fetchPage(null);panel.scrollIntoView({block:'start',behavior:'smooth'})
 }
 return {open,close:stop}
}

export function visibilityEditor(slot,{save,report,active}){
 const box=el('details',null,'history-edit'),label=slot.published?'公開を停止':'公開する'
 box.append(el('summary',label))
 const form=el('form',null,'stack'),reason=reasonField(),submit=el('button',label+'して保存','primary')
 submit.textContent=slot.published?'公開を停止して保存':'公開して保存';submit.type='submit'
 form.append(el('p','公開状態だけを変更します。既に確定した予約は取り消されません。','field-hint'),reason.label,submit)
 box.append(form)
 form.onsubmit=async event=>{
   event.preventDefault();submit.disabled=true
   try{await save({revision:slot.revision,published:!slot.published,reason:reason.field.value.trim()})}
   catch(error){if(active())report(error.message)}
   finally{submit.disabled=false}
 }
 return box
}

export function bookingEditor(slot,{store,today,load,save,active,report}){
 const box=el('details',null,'history-edit')
 box.append(el('summary','予約の日程変更・取消'))
 const form=el('form',null,'stack')
 const actionLabel=el('label','操作','field'),action=el('select')
 action.name='action';action.replaceChildren(new Option('日程を変更','reschedule'),new Option('予約を取り消す','cancel'));actionLabel.append(action)
 const target=el('div',null,'stack'),dateLabel=el('label','変更先の営業日','field'),date=el('input')
 date.type='date';date.name='date';date.min=today;date.max=shiftDay(today,90);date.required=true
 date.value=slot.reception_date??localTime(slot.starts_at,store.timezone).date
 if(date.value<today)date.value=today
 dateLabel.append(date)
 const slotLabel=el('label','変更先の公開済み枠','field'),choice=el('select')
 choice.name='slot';choice.required=true;slotLabel.append(choice)
 const status=el('p','','field-hint')
 target.append(dateLabel,slotLabel,status)
 const reason=reasonField(true),ackLabel=el('label','応募者本人に変更内容を連絡し、確認済みです。','history-ack'),ack=el('input')
 ack.type='checkbox';ack.name='applicant_notified';ack.required=true;ack.className='inline-check';ackLabel.prepend(ack)
 const submit=el('button','日程変更を確定','primary');submit.type='submit'
 form.append(el('p','応募者と調整済みの場合だけ操作してください。元の予約・変更理由・操作担当者を履歴に保存します。','field-hint'),actionLabel,target,reason.label,ackLabel,submit)
 box.append(form)
 let generation=0,loaded=false
 async function options(){
   const run=++generation;choice.replaceChildren(new Option('空き枠を確認中…',''));choice.disabled=true;submit.disabled=true;status.textContent=''
   const selectedDay=date.value
   if(!selectedDay){choice.replaceChildren(new Option('変更先の営業日を選択',''));return}
   try{
     const data=await load(selectedDay)
     if(!active()||generation!==run||action.value==='cancel')return
     const blocks=data.week?.local_blocks??[]
     const choices=data.slots.filter(s=>s.id!==slot.id&&s.channel_id===slot.channel_id&&!s.booking_id&&s.published&&s.in_hours&&!s.host_unavailable&&!s.holiday_status&&!s.google_status&&!s.line_disconnected_at&&
       s.reception_date===selectedDay&&Date.parse(s.starts_at)>Date.now()&&!blocks.some(b=>Date.parse(s.starts_at)<Date.parse(b.ends_at)&&Date.parse(s.ends_at)>Date.parse(b.starts_at)))
     choice.replaceChildren(new Option('日時を選択',''),...choices.map(s=>new Option(formatAppointment(s,store.timezone)+(s.host_name?' · '+s.host_name:''),s.id)))
     choice.disabled=false;submit.disabled=!choices.length
     status.textContent=choices.length?'空いている公開済み枠から選べます。':'この日の空き枠はありません。別の営業日を選ぶか、面談枠を公開してください。'
   }catch(error){if(active()&&generation===run){choice.replaceChildren(new Option('取得できませんでした',''));status.textContent='空き枠を取得できませんでした。';report(error.message)}}
 }
 function sync(){
   const cancel=action.value==='cancel';target.hidden=cancel;date.disabled=cancel;submit.disabled=false;if(cancel)generation++
   choice.required=!cancel;choice.disabled=cancel||!loaded;submit.textContent=cancel?'予約取消を確定':'日程変更を確定'
   if(!cancel)options()
 }
 box.ontoggle=()=>{if(box.open&&!loaded){loaded=true;sync()}}
 date.onchange=options;action.onchange=sync
 form.onsubmit=async event=>{
   event.preventDefault()
   const cancel=action.value==='cancel'
   const explanation=reason.read()
   if(!ack.checked||!explanation||(!cancel&&!choice.value))return
   if(!confirm(cancel?'この応募者の予約を取り消しますか？ 確定済みの予定・通知も更新され、履歴に残ります。':'選択した枠に予約を変更しますか？ 既存の予定・通知も更新され、履歴に残ります。'))return
   submit.disabled=true
   try{await save({action:action.value,revision:slot.booking_revision,reason:explanation,applicant_notified:true,...(cancel?{}:{slot:choice.value})})}
   catch(error){if(active())report(error.message)}finally{submit.disabled=false}
 }
 return box
}
