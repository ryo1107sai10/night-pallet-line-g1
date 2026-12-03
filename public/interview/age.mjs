import {jsonFetch} from '/static/api-client.mjs'
import {parseReportedAge,lineAgeMessageUrl} from './age-field.mjs?v=age-text-20261203'
const input=document.querySelector('#applicant-age')
const link=document.querySelector('#age-line')
const value=document.querySelector('#age-value')
const notice=document.querySelector('#age-notice')
let chat=''
function update(){
  const raw=input.value,age=parseReportedAge(raw),url=lineAgeMessageUrl(chat,age)
  value.hidden=!raw
  value.textContent=age===null?'現在のご年齢を入力してください（例：25歳）。':'LINEに送る数字：'+age
  link.hidden=!url
  if(url)link.href=url
  else link.removeAttribute('href')
}
input.addEventListener('input',update)
update()
try{
  const connection=location.pathname.split('/').filter(Boolean).at(-1)
  const res=await jsonFetch('/api/v1/interview-link/'+encodeURIComponent(connection)+'/reissue-info')
  if(res.ok){
    const info=await res.json()
    if(lineAgeMessageUrl(info.chat,'1'))chat=info.chat
  }
}catch{/* Nothing is submitted from this page. A manual LINE reply remains available. */}
notice.textContent=chat?'年齢を入力するとLINEへ戻るボタンが表示されます。':'この画面からLINEを開けません。元のLINEトークに年齢を直接送信してください。'
update()
