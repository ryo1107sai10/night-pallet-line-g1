// Shared definition for new and existing recruitment forms.
export const minimumAge=1
export const maximumAge=120
// Only a single explicitly stated current age is accepted. NFKC handles
// full-width digits and half-width katakana; Japanese numbers are enumerated.
const digits='〇一二三四五六七八九'
const kanjiAges=new Map()
for(let n=minimumAge;n<=maximumAge;n++){
  const rest=n%100,tens=Math.floor(rest/10),ones=rest%10
  const ten=tens?(tens===1?'十':digits[tens]+'十'):''
  const normal=(n>=100?'百':'')+ten+(ones?digits[ones]:'')
  kanjiAges.set(normal,n)
  kanjiAges.set(normal.replace(/^百/,'一百'),n)
  if(tens===1){
    kanjiAges.set((n>=100?'百':'')+'一十'+(ones?digits[ones]:''),n)
    if(n>=100)kanjiAges.set('一百一十'+(ones?digits[ones]:''),n)
  }
  const digitwise=String(n).split('').map(d=>digits[Number(d)]).join('')
  kanjiAges.set(digitwise,n)
  kanjiAges.set(digitwise.replaceAll('〇','零'),n)
}
for(let n=20;n<30;n++)kanjiAges.set('廿'+(n===20?'':digits[n-20]),n)
for(let n=30;n<40;n++)kanjiAges.set('卅'+(n===30?'':digits[n-30]),n)
kanjiAges.set('はたち',20);kanjiAges.set('ハタチ',20)
// Common written-out Japanese pronunciations (including alternate readings).
const spoken=[[''],['いち'],['に'],['さん'],['よん','し'],['ご'],['ろく'],['なな','しち'],['はち'],['きゅう','く']]
for(let n=minimumAge;n<=maximumAge;n++){
  const rest=n%100,tens=Math.floor(rest/10),ones=rest%10
  for(const ten of (tens===0?['']:tens===1?['じゅう','いちじゅう']:spoken[tens].map(v=>v+'じゅう')))
    for(const one of spoken[ones])kanjiAges.set((n>=100?'ひゃく':'')+ten+one,n)
}
export function parseReportedAge(raw){
  if(typeof raw==='number')return Number.isInteger(raw)&&raw>=minimumAge&&raw<=maximumAge?raw:null
  if(typeof raw!=='string'||raw.length>200)return null
  const value=raw.normalize('NFKC').trim().replace(/[ァ-ヶ]/g,c=>String.fromCharCode(c.charCodeAt(0)-0x60))
  // Birth dates, ranges, future ages, multiple numbers, decimals, signs and
  // questions must not get through. Accept only harmless trailing emphasis.
  const m=/^(?:(?:私は|わたしは|僕は)\s*)?(?:(?:現在の)?(?:ご)?年齢\s*(?:は|:)?\s*|現在\s*)?満?\s*([0-9]{1,3}|[〇零一二三四五六七八九十百廿卅]{1,6}|[ぁ-ゖ]{1,16}?)(?:\s*(?:歳|才|さい))?(?:\s*(?:です|でございます))?[\s。.!\uFE0F\u200D\p{Extended_Pictographic}\p{Emoji_Modifier}]*$/u.exec(value)
  if(!m)return null
  const age=/^[0-9]+$/.test(m[1])?Number(m[1]):kanjiAges.get(m[1])
  return Number.isInteger(age)&&age>=minimumAge&&age<=maximumAge?age:null
}

export function isAgeLabel(value){
  return typeof value==='string'&&/^(?:ご)?年齢(?:\((?:歳|才|さい|サイ)\))?$/.test(value.normalize('NFKC').replace(/\s/g,''))
}
export function isAgeInputField(field){
  return !!field&&['text','long','choice'].includes(field.kind)&&isAgeLabel(field.label)
}
export function lineAgeMessageUrl(chat,age){
  const parsed=parseReportedAge(age)
  if(parsed===null||typeof chat!=='string')return ''
  try{
    const url=new URL(chat)
    if(url.origin!=='https://line.me'||url.username||url.password||url.search||url.hash||
      !/^\/R\/oaMessage\/(?:%40|@)[a-zA-Z0-9_.-]{1,40}\/?$/i.test(url.pathname))return ''
    const path=url.pathname.replace(/\/$/,'')
    return 'https://line.me'+path+'/?'+encodeURIComponent(String(parsed))
  }catch{return ''}
}
