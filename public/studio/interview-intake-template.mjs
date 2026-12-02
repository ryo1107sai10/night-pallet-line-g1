// Reusable, anonymized copy. No example applicant data, store name, or old link.
export const intakeTemplate=Object.freeze({
  greeting:'初めまして！{{store}}です。\nこちらのアカウントでは、体験入店や求人についてのお問い合わせに対応しています。\n\n⚠️ まだ応募は完了していません。\n✅ 応募する方は下の「応募する」を押してください。',
  name:'「お名前」を入力してください。',
  station:'「最寄駅」を入力してください。',
  age:'「ご年齢」を選択してください。',
  thanks:'{{name}}さま\nご回答いただきありがとうございます。\n\n面談の日程を組ませていただきたく、下記の予約カレンダーより希望日程を選んでください。\n\n▼▼▼予約カレンダー▼▼▼',
  confirm:'ご予約いただきありがとうございます。\n予約日時：{{booking}}（対面）',
  reminder:'予約時刻の【3時間前】になりましたのでお知らせします。\n\n予約日時：{{booking}}（対面）\n\n予約の詳細確認、日程変更、キャンセルは下のボタンから行えます。\n確認できましたらOKをお願いします！',
  faqUrl:'',mapUrl:'',reminder3h:true,
})
// Older drafts and published settings have no unblock override. They inherit
// the main flow automatically, rather than becoming a second scenario.
export function unblockSettings(settings){
  const base=Object.fromEntries(['greeting','name','station','age','thanks'].map(key=>[key,settings[key]]))
  const custom=settings.unblock
  if(!custom||custom.mode!=='custom')return {...base,mode:custom?.mode==='off'?'off':'same'}
  return {...base,...custom,mode:'custom'}
}
// Optional age-limit route, deliberately off in every existing template.
export const defaultAgeGate=Object.freeze({maxAge:35,holdMessage:'ご回答ありがとうございます。応募条件について確認が必要なため、担当者がご案内します。'})
export const consentPrompt='応募に必要な情報（氏名・最寄駅・年齢）を、店舗の採用・面談調整のために管理します。\n内容をご確認の上、応募方法を選んでください。\nLINEで確定通知・リマインドを希望しない場合も応募できます。\n途中で「応募取消」と送ると中止できます。'
export const intakeVariable=(body,values)=>body.replace(/\{\{(store|name|booking)\}\}/g,(_,key)=>values[key]??'')
export function normalizeAnswer(stage,raw){
  const value=String(raw??'').trim()
  if(stage==='age'){const age=value.normalize('NFKC');return /^\d{1,3}$/.test(age)&&Number(age)>=1&&Number(age)<=120?String(Number(age)):null}
  return ['name','station'].includes(stage)&&value.length>0&&value.length<=80&&!/[\x00-\x1f\x7f]/.test(value)?value:null
}

export function validIntakeAgeGate(gate){
  const valid=value=>Number.isInteger(value)&&value>=1&&value<=120
  return !!gate&&(valid(gate.minAge)||valid(gate.maxAge))&&(gate.minAge===undefined||valid(gate.minAge))&&(gate.maxAge===undefined||valid(gate.maxAge))&&(gate.minAge===undefined||gate.maxAge===undefined||gate.minAge<=gate.maxAge)
}
export function matchesIntakeAgeGate(gate,age){return validIntakeAgeGate(gate)&&Number.isInteger(age)&&age>=1&&age<=120&&(gate.minAge===undefined||age>=gate.minAge)&&(gate.maxAge===undefined||age<=gate.maxAge)}
export function intakeAgeLabel(gate){return [gate.minAge===undefined?null:gate.minAge+'歳以上',gate.maxAge===undefined?null:gate.maxAge+'歳以下'].filter(Boolean).join('・')||'年齢条件未設定'}

// LINE allows at most 13 quick replies per message. Common ages take two taps;
// the remaining ranges use one further choice so every age 1–120 is available.
const ageGroups={
  root:{children:['under18','18-24','25-29','30-39','40plus']},
  under18:{label:'17歳以下',children:['1-12','13-17']},
  '18-24':{label:'18〜24歳',min:18,max:24},
  '25-29':{label:'25〜29歳',min:25,max:29},
  '30-39':{label:'30〜39歳',min:30,max:39},
  '1-12':{label:'1〜12歳',min:1,max:12},
  '13-17':{label:'13〜17歳',min:13,max:17},
  '40plus':{label:'40歳以上',children:Array.from({length:8},(_,i)=>{const min=40+i*10;return min+'-'+(min===110?120:min+9)})},
}
for(const range of ageGroups['40plus'].children){
  const [min,max]=range.split('-').map(Number)
  ageGroups[range]={label:min+'〜'+max+'歳',min,max}
}
const ageChoicePrefix='年齢選択：'
export function intakeAgeMenu(group){
  const id=typeof group==='string'&&Object.hasOwn(ageGroups,group)?group:'root'
  const g=ageGroups[id]
  const options=g.children?g.children.map(key=>({label:ageGroups[key].label,group:key})):
    Array.from({length:g.max-g.min+1},(_,i)=>({label:(g.min+i)+'歳',age:String(g.min+i)}))
  if(id!=='root')options.push({label:'年齢層に戻る',group:'root'})
  return {group:id,hint:g.children?'下のボタンで年齢層を選択してください。':'下のボタンで正確な年齢を選択してください。',options:options.map(o=>({...o,text:ageChoicePrefix+o.label}))}
}
export const isIntakeAgeSelection=phrase=>typeof phrase==='string'&&phrase.startsWith(ageChoicePrefix)
export function selectedIntakeAge(phrase,group){
  return intakeAgeMenu(group).options.find(o=>o.text===phrase)??null
}
export function intakeAgePath(age){
  const value=Number(age)
  if(!Number.isInteger(value)||value<1||value>120)return []
  const contains=id=>{const g=ageGroups[id];return g.children?g.children.some(contains):value>=g.min&&value<=g.max}
  const path=[]
  let group='root'
  while(group){
    const menu=intakeAgeMenu(group)
    const choice=menu.options.find(o=>o.age===String(value)||o.group&&o.group!=='root'&&contains(o.group))
    if(!choice)break
    path.push({menu,choice})
    group=choice.group
  }
  return path
}
