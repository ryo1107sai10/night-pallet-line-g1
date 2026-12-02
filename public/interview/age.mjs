import {jsonFetch} from '/static/api-client.mjs'
import {populateAgeSelect,lineAgeMessageUrl} from './age-field.mjs'
const select=populateAgeSelect(document.querySelector('#applicant-age'))
const link=document.querySelector('#age-line')
const value=document.querySelector('#age-value')
const notice=document.querySelector('#age-notice')
let chat=''
function update(){
  const age=select.value,url=lineAgeMessageUrl(chat,age)
  value.hidden=!age
  value.textContent=age?'LINEに送る数字：'+age:''
  link.hidden=!url
  if(url)link.href=url
  else link.removeAttribute('href')
}
select.addEventListener('change',update)
update()
try{
  const connection=location.pathname.split('/').filter(Boolean).at(-1)
  const res=await jsonFetch('/api/v1/interview-link/'+encodeURIComponent(connection)+'/reissue-info')
  if(res.ok){
    const info=await res.json()
    if(lineAgeMessageUrl(info.chat,'1'))chat=info.chat
  }
}catch{/* Nothing is submitted from this page. A manual LINE reply remains available. */}
notice.textContent=chat?'年齢を選ぶとLINEへ戻るボタンが表示されます。':'この画面からLINEを開けません。元のLINEトークに選んだ数字を直接送信してください。'
update()
