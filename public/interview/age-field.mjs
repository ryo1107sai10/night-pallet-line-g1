// Shared definition for new and existing recruitment forms.
export const minimumAge=1
export const maximumAge=120
export const ageValues=Object.freeze(Array.from({length:maximumAge-minimumAge+1},(_,i)=>String(i+minimumAge)))

export function isAgeLabel(value){
  return typeof value==='string'&&/^(?:ご)?年齢(?:\(歳\))?$/.test(value.normalize('NFKC').replace(/\s/g,''))
}
export function isAgeSelectField(field){
  // A store's existing explicit choice list is already a dropdown and retains
  // its own options. Do not overwrite it or reinterpret unrelated questions.
  return !!field&&['text','long'].includes(field.kind)&&isAgeLabel(field.label)
}
export function populateAgeSelect(select){
  select.add(new Option('年齢を選択してください',''))
  for(const age of ageValues)select.add(new Option(age+'歳',age))
  return select
}
export function lineAgeMessageUrl(chat,age){
  if(!ageValues.includes(String(age))||typeof chat!=='string')return ''
  try{
    const url=new URL(chat)
    if(url.origin!=='https://line.me'||url.username||url.password||url.search||url.hash||
      !/^\/R\/oaMessage\/(?:%40|@)[a-zA-Z0-9_.-]{1,40}\/?$/i.test(url.pathname))return ''
    const path=url.pathname.replace(/\/$/,'')
    return 'https://line.me'+path+'/?'+encodeURIComponent(String(age))
  }catch{return ''}
}
