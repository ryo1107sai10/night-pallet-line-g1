import {apiError,jsonFetch} from './api-client.mjs'
const $=id=>document.getElementById('factor-'+id)
const start=$('start'),confirm=$('confirm'),status=$('status')
let link=location.hash.slice(1),challenge='',expiry
history.replaceState(null,'',location.pathname)
function clear(){
  clearTimeout(expiry)
  start.reset();confirm.reset()
  start.hidden=confirm.hidden=true
  $('qr').removeAttribute('src');$('key').textContent=''
  challenge='';link=''
}
window.addEventListener('pagehide',clear)
window.addEventListener('pageshow',e=>{if(e.persisted)status.textContent='本人専用リンクを開き直してください。'})
if(link)start.hidden=false
else status.textContent='本人専用リンクを開き直してください。'
async function submit(e){
  e.preventDefault()
  const form=e.currentTarget,button=form.querySelector('button')
  if(button.disabled||!link)return
  button.disabled=true
  const data=form===start?{link,action:'start',password:start.elements.password.value}:
    {link,challenge,action:'confirm',code:confirm.elements.code.value}
  form.reset()
  status.classList.remove('error');status.textContent='確認しています…'
  try{
    const response=await jsonFetch('/api/v1/auth/master/authenticator',{method:'POST',body:JSON.stringify(data)})
    const result=await response.json()
    if(!link)return
    if(!response.ok)throw apiError(response,result,'登録内容を確認してください。')
    if(form===start){
      challenge=result.challenge
      $('account').textContent='法人ID '+result.login_id+' ／ '+new Date(result.expires_at).toLocaleTimeString('ja-JP')+'までに入力'
      $('qr').src=result.qr;$('key').textContent=result.setup_key
      start.hidden=true;confirm.hidden=false
      status.textContent='新しい認証アプリで登録してください。'
      expiry=setTimeout(()=>{clear();status.textContent='登録時間を過ぎました。本人専用リンクを開き直してください。'},Math.max(0,new Date(result.expires_at)-Date.now()))
    }else{
      clear()
      status.textContent=result.replaced?'再登録が完了しました。旧端末の認証は無効です。次の6桁に切り替わったらログインしてください。':
        '登録が完了しました。管理者に完了をお伝えください。2段階認証が有効になるまでは今までの方法でログインできます。'
    }
  }catch(error){
    if(error.code==='FACTOR_UNAVAILABLE')clear()
    status.classList.add('error');status.textContent=error.message
  }finally{button.disabled=false}
}
start.onsubmit=confirm.onsubmit=submit
