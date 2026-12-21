import {seek,decision,takeAnswer} from './intake-rules.mjs'
// Disposable applicant. Only plain snapshots and the editor's pure functions enter here.
// No persistence, transport, actual contact, real slot ID or booking token.
import {simulate,localInstant,localPart,triggers} from './engine.mjs'
import {intakePlan,intakeConsent,questionPrompt,postQuestionStart,postQuestionDone,linkHeading,intakeTemplate,intakeVariable,normalizeAnswer,unblockSettings,
  matchesIntakeAgeGate,validIntakeAgeGate,intakeAgeLabel,intakeAgeQuestion,
  intakeFreeAgeHint,intakeAgeRetry,intakeAgeReview} from './interview-intake-template.mjs?v=routes-20261221'

const minute=60000,day=1440*minute
const links={interview_link:'https://example.invalid/practice',booking_url:'https://example.invalid/change',customer_link:'https://example.invalid/customer'}
const sampleRules={
  new_friend:[['follow'],['form','interview_booked']],unanswered:[['follow'],['form']],
  new_application:[['form'],[]],interview_pending:[['form_unbooked','interview_cancelled'],['interview_booked']],
  interview_booked:[['interview_booked'],['interview_cancelled']],interview_cancelled:[['interview_cancelled'],['interview_booked']]
}
const prompts={branch_review:'担当者の確認を待っています',question:'追加質問に回答してください',post_question:'面談確定後の質問に回答してください',invited:'「応募する」を押してください',consent:'通知の有無を選んでください',name:'仮名を入力',station:'架空の最寄駅を入力',age:'年齢を入力（例 ２５さい）',
  review:'年齢の確認待ち',hold:'年齢条件の確認待ち',ready:'面接日時を選べます',closed:'応募の受付を終了しました',scenario:'応募者として返信できます',off:'解除時の案内はオフです'}
export const hour=60*minute
export const practiceText=text=>String(text??'').replaceAll(links.interview_link,'【模擬の予約リンク】')
  .replaceAll(links.booking_url,'【模擬の変更リンク】').replaceAll(links.customer_link,'【模擬リンク】')
  .replace(/https?:\/\/[^\s]+/gi,'【外部リンク・練習中は無効】')

export function createPractice(options){
  const {intake,flow,catalog,store,zone='Asia/Tokyo',cutoff='06:00',person={},sample=false,refollow=false}=structuredClone(options)
  const settings=intake??intakeTemplate
  const plan=intakePlan(settings),pre=plan.filter(q=>q.after!=='confirm'),post=plan.filter(q=>q.after==='confirm')
  const sequence=()=>state.stage==='post_question'?post:pre
  function nextIntake(current,route){
    const result=seek(sequence(),state,current,route)
    state.skipped=result.skipped
    for(const msg of result.prefix)say(msg)
    return result.item
  }
  function resetRoute(){
    state.skipped=[];state.detail=null;state.details=[];state.misses=0;state.choices=[];state.routeKey=null
  }
  function ask(item){
    state.stage=item.key.startsWith('extra_')?(item.after==='confirm'?'post_question':'question'):item.key
    state.choices=state.detail?[]:item.choices??[]
    if(state.detail){say(item.routes[state.detail.index].ask);return}
    const body=questionPrompt(item,plan,messages,{name:state.answers.name,store})
    say(item.key==='age'?intakeAgeQuestion(body)+'\n'+intakeFreeAgeHint:body)
  }
  function offerFollowup(){
    return !!(post.length&&state.stage==='ready'&&state.completed&&state.consent&&state.booking>state.now&&!state.postDone)
  }
  const start=options.start??(person.start?localInstant(person.start,zone):null)??localInstant(localPart(Date.now(),zone).date+'T12:00',zone)
  const atString=t=>{const p=localPart(t,zone);return p.date+'T'+p.time}
  const format=t=>atString(t).slice(5).replace('-','/').replace('T',' ')
  const weekday=t=>new Intl.DateTimeFormat('ja-JP',{weekday:'short',timeZone:zone}).format(t)
  const tags=new Set(person.tags??[])
  const definitions=(catalog?.definitions??[]).filter(t=>t.active)
  const label=key=>definitions.find(t=>t.tag_key===key)?.label??key
  const state={now:start,stage:'invited',answers:{},failures:0,history:[],consent:person.consent??true,
    blocked:false,booking:null,pending:null,tags,reminders:[],completed:false,ack:false}
  let messages=settings,run=null
  function emit(kind,text){
    state.history.push({at:state.now,kind,text:practiceText(text)})
  }
  const note=text=>emit('note',text),skip=text=>emit('skip',text)
  const say=text=>{if(!text?.trim())skip('文面が空です。編集画面で入力してください。');else emit('shop',text)}
  function tag(key,add){
    if(tags.has(key)===add)return
    if(add)tags.add(key);else tags.delete(key)
    note((add?'タグ付与　':'タグ解除　')+label(key))
  }
  function autoTags(event){
    if(!catalog?.enabled)return
    for(const def of definitions){
      if(event==='follow'&&state.completed&&['unanswered','new_friend'].includes(def.tag_key))continue
      const [add,remove]=sample&&sampleRules[def.tag_key]?sampleRules[def.tag_key]:[def.add_events??[],def.remove_events??[]]
      if(add.includes(event)||remove.includes(event))tag(def.tag_key,add.includes(event))
    }
  }

  // Re-evaluate the unelapsed part of the selected graph using the existing
  // simulator. Timeline entries take effect after already displayed steps.
  function recalculate(){
    if(!run)return
    const result=simulate(flow,run.person)
    if(result.errors.length){skip(result.errors.map(e=>e.message).join('\n'));run=null;return}
    run.future=result.events.filter(e=>e.type!=='event'&&!run.seen.has(e.id))
  }
  function change(action,extra={}){
    if(!run?.future.length)return
    if(action==='reply'&&run.person.timeline.some(e=>e.action==='reply'))return
    const afterMinutes=1+Math.floor((state.now-run.start)/minute)
    const timeline=run.person.timeline
    if(timeline.length>=20||afterMinutes>525600){
      run=null;skip('時系列テストの上限です。最初からやり直してください。');return
    }
    timeline.push({afterMinutes,action,...extra})
    recalculate()
  }
  function fire(event){
    if(!flow||run||!(event==='direct'||flow.trigger===event||
        (flow.trigger==='first_unbooked'&&event==='form')||
        (flow.trigger==='tag_added'&&tags.has(flow.triggerTag))))return
    if(event==='direct'&&flow.trigger==='tag_added'&&flow.triggerTag)tag(flow.triggerTag,true)
    if(flow.trigger==='first_unbooked'&&(state.booking||person.cancelled)){
      skip('予約歴があるため、未予約の人への再案内は始まりません。')
      return
    }
    const age=state.answers.age?Number(state.answers.age):person.age
    const profile={cutoff,dayCount:0,weekCount:0,assigned:true,bookingLinkValid:true,adult:true,...person,
      tags:[...tags],age,zone,start:atString(state.now),timeline:[],consent:state.consent,blocked:state.blocked,
      booked:!!state.booking,bookingAt:state.booking?atString(state.booking):'',
      values:{...person.values,...links,store,name:state.answers.name||person.values?.name||'応募者サンプル',
        booking:state.booking?format(state.booking):''}}
    note('ステップ開始　'+flow.name+'（'+triggers[flow.trigger]+'）')
    run={start:state.now,person:profile,seen:new Set(),future:[],branch:null}
    recalculate()
    drain()
  }
  function drain(){
    while(run?.future.length&&Date.parse(run.future[0].at)<=state.now){
      const e=run.future.shift()
      run.seen.add(e.id)
      if(e.state==='held'){skip(e.name+'　'+e.detail);continue}
      if(e.type==='message'){
        if(state.blocked){skip('ブロック中のため配信しません。');continue}
        run.branch=null
        if(e.rich?.imageUrl)note('画像付きメッセージ（画像の読み込みは省略）')
        say([e.rich?.title,e.message,...(e.rich?.buttons??[]).map(b=>'［'+b.label+'］')].filter(Boolean).join('\n'))
      }else if(e.type==='tag'){
        const n=flow.nodes.find(n=>n.id===e.id)
        tag(n.tag,n.action!=='remove')
      }else if(e.type==='branch'){run.branch=e.name+'　'+e.detail;note(run.branch)}
      else if(e.type==='task')note(e.detail)
      else if(e.type==='end'){
        if(run.branch)skip(run.branch+'。この分岐では追加の配信がありません。')
        note('ステップ終了　'+e.name)
      }
    }
  }
  function entry(returning){
    resetRoute()
    messages=returning?unblockSettings(settings):settings
    state.stage='invited';state.failures=0
    if(!state.completed)state.answers={}
    if(returning&&messages.mode==='off'){
      state.stage='off';skip('ブロック解除時のステップがオフのため、挨拶を送りません。');return
    }
    say(intakeVariable(messages.greeting,{store}))
    fire('follow')
  }
  function routeAge(){
    const gate=settings.ageGate
    if(gate&&!matchesIntakeAgeGate(gate,Number(state.answers.age))){
      state.stage='hold'
      say(gate.holdMessage)
      skip((validIntakeAgeGate(gate)?'年齢条件（'+intakeAgeLabel(gate)+'）の対象外です。':'年齢条件が未設定です。')+'予約リンクは送りません。')
      return
    }
    state.stage='ready'
    if(state.completed)say('応募情報は回答済みです。面談のご確認はこちらからお願いします。')
    else{
      say(pre.some(q=>q.after==='thanks')?linkHeading:intakeVariable(messages.thanks,{name:state.answers.name,store}))
      fire('form')
    }
  }
  function send(raw){
    const text=String(raw).trim()
    if(!text||state.blocked)return
    emit('me',text)
    if(text==='OK'&&state.ack){state.ack=false;note('面接前の確認を受け付けました。');return}
    if(!intake){
      change('reply')
      if(!run?.future.length)note('このステップは終了しています。')
      else note('返信ありとして次の配信条件を判定します。')
      return
    }
    if(text===postQuestionStart&&post.length){
      if(offerFollowup()){resetRoute();state.stage='post_question';ask(nextIntake())}
      return
    }
    if(text==='応募取消'&&state.stage==='post_question'){
      state.stage='ready';clearPost();note('追加質問を中止しました。予約はそのままです。');return
    }
    if(text==='応募取消'&&!state.completed){
      state.stage='closed';state.answers={};state.failures=0
      note('応募を中止しました。「応募する」で再開できます。');return
    }
    if(state.stage==='branch_review')return
    if(text==='応募する'){
      resetRoute()
      if(!state.completed){state.answers={};state.failures=0}
      clearPost();state.stage='consent';say(intakeConsent(settings));return
    }
    if(state.stage==='consent'){
      if(!['通知ありで応募','通知なしで応募'].includes(text)){skip('通知の有無を選択してください。');return}
      state.consent=text==='通知ありで応募'
      if(!state.consent&&state.completed){
        state.reminders=[];state.ack=false;change('consent_off')
      }
      if(state.completed){routeAge();return}
      ask(nextIntake());return
    }
    const stage=state.stage
    if(['name','station','age','question','post_question'].includes(stage)){
      if(['通知ありで応募','通知なしで応募','面談確認OK'].includes(text))return
      if(stage==='post_question'&&(!state.consent||!(state.booking>state.now)))return
      const current=nextIntake()
      if(!current)return
      const value=normalizeAnswer(stage,text)
      const d=value?takeAnswer(sequence(),state,current,value,[...tags],settings.faqs):decision({key:current.key},text,{},[],settings.faqs)
      const r=d.route
      if(d.index!==undefined){
        state.routeKey=current.id
        if(r.remove)tags.delete(r.remove)
        if(r.add)tags.add(r.add)
        note(['判定　'+d.reason,r.add?'タグを付与　'+label(r.add):'',r.remove?'タグを解除　'+label(r.remove):'',r.trigger?'別配信の起動条件を確認（ここでは配信しません）':''].filter(Boolean).join(' ／ '))
      }
      if(d.kind==='handoff'){
        state.resumeStage=stage;state.stage='branch_review'
        say(r?.reply||'担当者が確認します。こちらのトークでお待ちください。')
        skip(d.reason+' ／ 担当者確認に移動');return
      }
      if(d.kind==='end'){
        say(r.reply||'ご回答ありがとうございます。こちらでご案内を終了します。')
        state.stage=stage==='post_question'?'ready':'closed';if(stage==='post_question')state.postDone=true
        return
      }
      if(d.kind==='faq'||value&&d.kind==='retry'){say(d.reply??d.reason);ask(current);return}
      if(!value){
        if(stage!=='age'){skip('1〜80文字で1行に入力してください。');return}
        if(++state.failures===1)say(intakeAgeRetry)
        else{say(intakeAgeReview);state.stage='review';skip('年齢を2回読み取れないため担当者確認に切り替えました。予約リンクは発行しません。')}
        return
      }
      if(r?.reply)say(r.reply)
      if(d.kind==='detail'){ask(current);return}
      state.choices=[]
      if(stage==='age')note('年齢の判定　'+value+'歳')
      const blocked=stage==='age'&&settings.ageGate&&!matchesIntakeAgeGate(settings.ageGate,Number(value))
      const next=blocked?undefined:nextIntake(current,r)
      if(next&&!blocked)ask(next)
      else if(stage==='post_question'){
        state.stage='ready';state.postDone=true;say(postQuestionDone)
      }else{
        autoTags('form');autoTags('form_unbooked')
        routeAge();state.completed=true
      }
      return
    }
    change('reply')
    skip('この入力に対応する自動返信はありません。'+prompts[state.stage])
  }
  function retry(){
    if(state.stage==='branch_review'&&!state.blocked){
      state.stage=state.resumeStage;state.misses=0;ask(nextIntake());return
    }
    if(state.stage!=='review'||state.blocked)return
    state.failures=0;state.stage='age';say(intakeAgeRetry)
  }
  function block(){
    clearPost();state.blocked=!state.blocked;state.pending=null
    if(state.blocked){
      note('ブロックしました。解除するまで配信は届きません。')
      if(run?.future.length){skip('進行中のステップを停止しました。');run.future=[]}
      return
    }
    note('ブロックを解除しました。')
    autoTags('follow')
    if(intake)entry(true)
    else if(flow?.trigger==='follow'){run=null;fire('follow')}
    else skip('このステップの開始条件は「'+triggers[flow.trigger]+'」です。解除だけでは再開しません。')
  }
  // Synthetic slots are generated locally. A selection alone never commits a change.
  function slots(){
    const choices=[]
    for(let d=1;d<=7;d++){
      const date=localPart(state.now+d*day,zone).date
      for(const time of ['18:00','19:00','19:30','20:00','21:00','21:30']){
        const at=localInstant(date+'T'+time,zone)
        if(at&&at!==state.booking)choices.push(at)
      }
    }
    return choices
  }
  function request(at){
    if(state.blocked||state.pending||!canBook())return
    if(at===null ? !state.booking : !slots().includes(at))return
    state.pending={at,previous:state.booking}
    say((at===null?'この予約をキャンセルしますか？':state.booking?'次の日時に変更しますか？':'この日時で面接を予約しますか？')+
      '\n'+format(at??state.booking)+'（対面・30分）')
  }
  function clearPost(){
    if(!state.postDone)for(const q of post)delete state.answers[q.key]
    if(state.stage==='post_question')state.stage='ready'
  }
  function canBook(){return !state.blocked&&(!intake||state.stage==='ready'||state.stage==='post_question')&&(!state.booking||state.booking>state.now)}
  function dismiss(){state.pending=null;note('確定せずに戻りました。予約は変わりません。')}
  function confirm(){
    const p=state.pending
    if(!p||!canBook()||p.previous!==state.booking)return
    state.pending=null
    if(p.at!==null&&p.at<=state.now){skip('選んだ日時を過ぎました。選び直してください。');return}
    emit('me','この内容を確定')
    clearPost();state.booking=p.at;state.reminders=[];state.ack=false
    const kind=!p.at?'interview_cancelled':p.previous?'interview_changed':'interview_booked'
    const oldTags=new Set(tags)
    autoTags(p.at?'interview_booked':'interview_cancelled')
    if(run?.future.length&&p.previous&&['interview_booked','interview_changed','interview_cancelled'].includes(flow.trigger)){
      skip('予約内容が変わったため、以前の予約に対する配信を停止しました。')
      run.future=[]
    }
    change(p.at?'book':'cancel',p.at?{bookingAt:atString(p.at)}:{})
    for(const key of oldTags)if(!tags.has(key))change('tag_remove',{tag:key})
    for(const key of tags)if(!oldTags.has(key))change('tag_add',{tag:key})
    if(run?.future.length&&flow?.trigger==='first_unbooked'){
      skip('予約歴があるため、未予約の人への再案内を停止しました。')
      run.future=[]
    }
    if(!p.at)say('面接予約をキャンセルしました。')
    else{
      if(p.previous)say('面接日時を変更しました。\n'+format(p.previous)+' → '+format(p.at))
      else note('模擬予約を確定しました。')
      if(!state.consent)skip('通知なしで応募したため、確定通知とリマインドは届きません。')
      else{
        say(intakeVariable(settings.confirm,{store,booking:format(p.at)}))
        const eve=localInstant(localPart(p.at-day,zone).date+'T18:00',zone)
        if(eve&&eve>state.now+15*minute)state.reminders.push({at:eve,kind:'前日通知'})
        else skip('前日18時まで15分以内、または時刻を過ぎたため、前日通知はありません。')
        if(settings.reminder3h&&p.at-3*hour>state.now+minute)state.reminders.push({at:p.at-3*hour,kind:'3時間前通知'})
        if(!settings.reminder3h)note('3時間前の通知は設定でオフです。')
      }
    }
    if(intake){
      if(kind==='interview_changed'&&flow?.trigger===kind)run=null
      fire(kind)
    }
  }
  function next(){
    const upcoming=[...state.reminders]
    if(run?.future.length)upcoming.push({at:Date.parse(run.future[0].at),kind:run.future[0].name})
    if(state.booking>state.now)upcoming.push({at:state.booking,kind:'面接開始'})
    return upcoming.sort((a,b)=>a.at-b.at)[0]
  }
  function advance(until){
    if(!Number.isFinite(until)||until<=state.now||state.pending)return
    const initial=state.history.length
    for(let n=next();n&&n.at<=until;n=next()){
      state.now=n.at
      drain()
      while(state.reminders[0]?.at===state.now){
        const {kind}=state.reminders.shift()
        if(state.blocked||!state.consent){skip(kind+'は'+(state.blocked?'ブロック中':'通知なし')+'のため届きません。');continue}
        if(kind==='前日通知')say('面談のリマインドです。\n'+format(state.booking)+'（対面）')
        else{say(intakeVariable(settings.reminder,{store,booking:format(state.booking)}));state.ack=true}
      }
      if(state.now===state.booking){state.ack=false;note('面接開始時刻になりました。')}
    }
    state.now=until
    if(state.history.length===initial)note(next()?'この時間帯に配信はありません。次の予定まで進められます。':'この時間帯に配信はありません。')
  }
  function hint(){
    if(state.blocked)return 'ブロック中です。解除すると次の案内を確認できます。'
    if(state.pending)return 'トークで内容を確定するまで予約は変わりません。'
    if(state.booking&&state.booking<=state.now)return '面接開始時刻を過ぎました。最初から別の応募を試せます。'
    if(intake&&state.stage!=='ready')return prompts[state.stage]
    if(flow&&!run)return '「'+triggers[flow.trigger]+'」がステップの開始条件です。'
    if(next())return '次の予定　'+format(next().at)+'　'+next().kind
    if(intake)return prompts[state.stage]
    return 'ステップ終了。判定の理由はトーク内で確認できます。'
  }
  if(intake){
    autoTags('follow')
    entry(refollow)
  }else if(flow){
    state.stage='scenario'
    state.blocked=!!person.blocked
    if(person.booked)state.booking=(person.bookingAt?localInstant(person.bookingAt,zone):null)??start+2*day+7*hour
    fire('direct')
  }
  return {state,offerFollowup,format,weekday,slots,request,canBook,confirm,dismiss,send,block,retry,next,advance,hint,label}
}
