import {drawCalendarRequestManager} from './calendar-connect-manager.mjs'
import {sharedCalendarId,shareCalendarInstructions} from './google-picker.mjs'
const minuteDate=(value,zone)=>new Intl.DateTimeFormat('ja-JP',{timeZone:zone,year:'numeric',month:'numeric',day:'numeric',
  weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(value))
function el(tag,text,cls){
  const node=document.createElement(tag)
  if(text)node.textContent=text
  if(cls)node.className=cls
  return node
}
function button(text,fn){
  const b=el('button',text)
  b.type='button';b.onclick=fn
  return b
}
function field(label,type,name,value='',max){
  const wrapper=el('label',label,'field'),input=el('input')
  input.type=type;input.name=name;input.value=value
  if(max)input.maxLength=max
  wrapper.append(input)
  return wrapper
}

export function drawAvailability(root,state,zone,controls){
  const busyList=el('section',null,'box stack')
  busyList.id='google-calendar'
  busyList.append(el('h2','Googleカレンダー連携'))
  busyList.append(el('p',state.google_enabled===false?'この店舗ではGoogleカレンダーの照合を停止しています。':state.google.connected?(controls.demo?'サンプル予定を反映中 · 各日20:15〜21:00':state.primary_oauth?(state.google_write_enabled&&state.google_write_granted?'連携したカレンダーの空き時間を照合し、面談予定を登録します。':((state.google.calendar_id??'').endsWith('@group.calendar.google.com')?'店舗カレンダー連携済み':'メインカレンダー連携済み')+' · Googleの空き時間を直接照合しています。'):state.google.shared?(state.google_write_enabled&&state.google_write_granted?'共有カレンダーの空き時間を照合し、面談予定を登録します。':'空き時間の照合のみ · 予約の反映は未設定です。'):'連携中 · '+state.google.calendar_id):
    '連携すると、予定ありの時間帯と重なる面談枠を受付対象から外します。'))
  if(!controls.demo){
    const stateBox=el('div',null,'record stack')
    const checking=state.google_enabled===false?'OFF（Google予定は照合しません）':state.google_reconnect_required?'認可失効・再連携が必要です':state.google.connected?'連携済み':'未連携（Google照合が必要な予約は受付できません）'
    const writing=state.google_write_enabled?(state.google_reconnect_required?'Googleの再連携が必要です':state.google_write_granted&&state.google.connected?'予定登録の準備済み':'ON・Googleへの書き込み権限を確認してください'):'OFF（Googleに予約予定を書き込みません）'
    stateBox.append(el('strong','接続状態'),el('p','空き時間照合：'+checking),el('p','予定登録：'+writing))
    busyList.append(stateBox)
  }
  if(!controls.demo&&state.google_enabled!==false&&state.events_oauth_available&&controls.connectEvents){
    const card=el('div',null,'calendar-picker-card stack')
    card.append(el('strong','Google本人の認可で予定を読み書きする'),el('p','Googleアカウントで同意するだけで、メインカレンダーの空き時間照合と面談予定の登録・変更・取消ができます。共有設定は不要です。'))
    if(state.google_reconnect_required)card.append(el('p','Googleの認可が失効しています。再連携してください。','notice'))
    const connect=button(state.events_oauth?'Googleカレンダーと再連携':'Googleカレンダーと連携',event=>run(event.currentTarget,controls.connectEvents));connect.className='primary'
    card.append(connect);busyList.append(card)
  }
  if(!controls.demo&&state.google_enabled!==false&&(state.calendar_picker_available||state.events_oauth_available)&&controls.issueCalendarRequest){
    busyList.append(drawCalendarRequestManager(state.calendar_request,{...controls,eventsOAuthAvailable:!!state.events_oauth_available}))
  }
  if(controls.demo){
    busyList.append(button(state.google.connected?'サンプル予定の反映を停止':'サンプル予定を反映',
      event=>run(event.currentTarget,()=>controls.toggleDemo(!state.google.connected))))
  }else if(state.google_enabled!==false&&!state.events_oauth&&state.managed_calendar_account&&controls.connectShared){
    const link=el('details')
    link.open=!state.google.connected
    link.append(el('summary',state.google.connected?'共有カレンダーを設定・変更':'Googleカレンダーを連携（推奨）'))
    const layout=el('div',null,'stack calendar-connect-layout')
    const external=(label,url)=>{const a=el('a',label);a.href=url;a.target='_blank';a.rel='noopener noreferrer';return a}
    if(state.calendar_picker_available&&controls.discoverShared){
      const card=el('div',null,'calendar-picker-card stack')
      const pick=button('Googleからカレンダーを選ぶ',event=>run(event.currentTarget,controls.discoverShared));pick.className='primary'
      const privacy=el('a','Googleデータの取扱い（プライバシーポリシー）');privacy.href='/privacy/';privacy.target='_blank';privacy.rel='noopener noreferrer'
      card.append(el('strong','おすすめ · IDの入力不要'),el('p','メインカレンダーならGoogleの空き時間参照を許可するだけで連携できます。店舗専用カレンダーは共有設定から連携できます。'),pick,privacy)
      layout.append(card)
    }
    layout.append(external('店舗用カレンダーを新しく作成する ↗','https://calendar.google.com/calendar/u/0/r/settings/createcalendar'))
    const manual=el('details');manual.open=!state.calendar_picker_available
    manual.append(el('summary','うまくいかない場合：URL・IDから連携'))
    const f=el('form',null,'stack')
    const {box,settings}=shareCalendarInstructions(state.managed_calendar_account,state.primary_oauth?null:state.google.calendar_id)
    settings.textContent='Googleカレンダーの設定を開く ↗'
    const calendar=field('カレンダーの設定ページURL または ID','text','calendar_id',state.google.calendar_id??'',1200)
    const input=calendar.querySelector('input');input.required=true;input.autocapitalize='off';input.spellcheck=false
    input.placeholder='店舗専用カレンダーの設定ページURL または ID'
    const submit=el('button','空き時間を確認して連携する','primary')
    f.append(box,el('p','対象カレンダーを設定画面の「マイカレンダーの設定」から選び、ブラウザのアドレスバーのURLをコピーして貼り付けます。カレンダーIDを直接貼り付けても連携できます。新しいメインカレンダーとの連携は上の「Googleからカレンダーを選ぶ」を使用してください。'),calendar,submit)
    f.onsubmit=event=>{event.preventDefault();run(submit,async()=>{
      const id=sharedCalendarId(input.value,state.managed_calendar_linked?state.google.calendar_id:undefined)
      if(!id)throw new Error('設定ページのURLまたはカレンダーIDを確認してください。新しいメインカレンダーは「Googleからカレンダーを選ぶ」から連携してください。')
      if(state.google.connected&&id!==state.google.calendar_id&&!confirm('この店舗の空き状況の照合先を変更します。よろしいですか？'))return
      await controls.connectShared(id)
    })}
    manual.append(f);layout.append(manual);link.append(layout);busyList.append(link)
  }
  if(!controls.demo&&state.google_enabled!==false&&!state.events_oauth&&state.managed_calendar_account&&state.managed_calendar_linked&&controls.enableSharedWrite&&!(state.google_write_enabled&&state.google_write_granted)){
    const write=el('details');write.open=true
    write.append(el('summary','予約をGoogleカレンダーにも自動登録する'),el('p','既に確定している今後の予約も登録します。初期設定では予定名に応募者名を表示します（後から変更できます）。'),shareCalendarInstructions(state.managed_calendar_account,state.google.calendar_id,true).box,button('書き込み権限を確認して有効にする',event=>run(event.currentTarget,controls.enableSharedWrite)))
    if(state.google.calendar_id&&!state.google.calendar_id.endsWith('@group.calendar.google.com'))write.append(el('p','予定の書き込みは任意です。Google Workspaceの管理者が外部共有を制限している場合は使用できません。空き時間の照合はそのまま利用できます。メインカレンダーの編集権限は他の予定にも及ぶため、店舗専用アカウントを推奨します。'))
    busyList.append(write)
  }
  if(!controls.demo&&state.google_enabled!==false&&!state.events_oauth&&state.google.configured&&(!state.google_write_enabled||state.user_oauth_write_available!==false)&&!state.managed_calendar_linked&&(!state.google.shared||state.google_write_enabled)&&(!state.managed_calendar_account||state.google_write_enabled)){
    const link=el('form',null,'stack')
    const calendar=field('GoogleカレンダーID','text','calendar_id',state.google.calendar_id??'primary',250)
    calendar.querySelector('input').required=true
    link.append(calendar,el('p','自分のメインカレンダーは primary。共有カレンダーは設定画面にあるカレンダーIDを入力してください。'),
      el('button',state.google.connected?'Googleで再連携する':'Googleで連携する','primary'))
    link.onsubmit=event=>{
      event.preventDefault()
      const id=new FormData(link).get('calendar_id')
      run(link.querySelector('button'),()=>controls.connect(id))
    }
    busyList.append(link)
  }else if(!controls.demo&&state.google_enabled!==false&&!state.events_oauth_available&&!state.google.shared&&!state.managed_calendar_account)busyList.append(el('p','Google OAuth クライアントをアプリに設定すると連携できます。'))
  if(state.google_enabled!==false&&state.google_write_enabled){
    busyList.append(el('p',state.google_write_granted?(state.google_write_include_name?'面談が確定すると「【面接予約】(応募者名)」でGoogleカレンダーに予定を登録します。':'面談が確定すると、応募者名を含めずGoogleカレンダーに予定を登録します。'):
      state.managed_calendar_linked?'上の共有権限を確認して、有効にしてください。':state.user_oauth_write_available===false?'選択したカレンダーを共有し、書き込み権限を確認して有効にしてください。':'予定の登録・変更を行うには「Googleで連携」から書き込み権限を許可してください。'))
    if(state.google_write_granted){
      if(state.google_title_manage&&controls.saveTitle){
        const title=el('div',null,'record stack'),label=el('label','予定名に応募者名を表示する'),input=el('input');input.type='checkbox';input.checked=!!state.google_write_include_name;label.prepend(input)
        title.append(el('strong','Googleカレンダーの表示名'),label,el('p','オンにすると「【面接予約】(応募者名)」になります。選択中の店舗専用カレンダーで、限定公開の予定を閲覧できるユーザーに氏名が表示されます。'),button('表示名の設定を保存',event=>run(event.currentTarget,()=>controls.saveTitle(input.checked))))
        busyList.append(title)
      }
      busyList.append(button('予定の反映を再試行',event=>run(event.currentTarget,controls.retryWrites)))
    }
  }
  if(!controls.demo&&(state.events_oauth||state.google.connected&&(state.primary_oauth||!state.google.shared||(!state.managed_calendar_linked&&state.google_write_granted)))){
    const remove=el('details')
    remove.append(el('summary','連携を解除する'),el('p',state.events_oauth?'Googleへの認可を取り消します。既に登録した予約予定は削除しません。再連携まで空き時間照合と予約同期が停止します。':'Google照合を有効にしている店舗では、解除後は再連携まで新規予約を受け付けられない場合があります。'),
      button('連携解除を確定',event=>{if(!state.events_oauth||confirm('Googleのアクセス許可を取り消し、連携を解除しますか？'))return run(event.currentTarget,controls.disconnect)}))
    busyList.append(remove)
  }

  const blocks=el('section',null,'box stack')
  blocks.id='interview-blocks'
  blocks.append(el('h2','面談を受け付けない時間'))
  const form=el('form',null,'stack')
  const times=el('div',null,'time-fields')
  times.append(field('停止開始','datetime-local','start'),field('停止終了','datetime-local','end'))
  for(const input of times.querySelectorAll('input'))input.required=true
  form.append(times,field('管理用メモ（任意）','text','note','',120),el('button','受付停止時間を追加','primary'))
  form.onsubmit=event=>{
    event.preventDefault()
    run(form.querySelector('button'),async()=>{
      const input=new FormData(form)
      const start=controls.localInstant(input.get('start'),zone)
      const end=controls.localInstant(input.get('end'),zone)
      if(start===null||end===null||end<=start)throw new Error('終了は開始より後の有効な日時を入力してください。')
      if(end<=Date.now())throw new Error('終了日時を現在より後にしてください。')
      await controls.add({starts_at:new Date(start).toISOString(),ends_at:new Date(end).toISOString(),note:input.get('note')})
    })
  }
  blocks.append(el('p','停止時間に重なる枠の新規予約・日程変更を止めます。確定済みの面談は維持されます。'))
  if(state.interviews_enabled!==false)blocks.append(form)
  for(const block of state.blocks) {
    const row=el('div',null,'record stack')
    row.append(el('strong',minuteDate(block.starts_at,zone)+' 〜 '+minuteDate(block.ends_at,zone)))
    if(block.note)row.append(el('p',block.note,'wrap'))
    row.append(button('受付停止を解除',event=>run(event.currentTarget,()=>controls.remove(block.id))))
    blocks.append(row)
  }
  if(!state.blocks.length)blocks.append(el('p','受付停止時間は設定されていません。'))
  root.replaceChildren(busyList,blocks)

  async function run(control,fn){
    control.disabled=true
    try{await fn()}catch(error){controls.report(error.message??'操作できませんでした。')}
    finally{control.disabled=false}
  }
}
