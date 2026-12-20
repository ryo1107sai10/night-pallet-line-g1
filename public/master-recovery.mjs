import {jsonFetch,apiError} from './api-client.mjs'
const recovery=location.hash.slice(1)
if(location.hash)history.replaceState(null,'',location.pathname)
const form=document.getElementById('recovery-form'),notice=document.getElementById('recovery-notice')
function message(value,error=false){notice.textContent=value;notice.classList.toggle('error',error)}
let mfaRequired=true
const retry=document.getElementById('recovery-check-again')
async function checkLink(){
  retry.hidden=true
  if(!recovery){message('管理者から受け取った最新の再設定リンクを開いてください。画面を更新した場合は同じリンクを開き直してください。',true);return}
  try{
    message('再設定リンクを確認しています…')
    const response=await jsonFetch('/api/v1/auth/master/recovery/policy',{method:'POST',body:JSON.stringify({recovery})})
    const result=await response.json()
    if(!response.ok)throw apiError(response,result,'再設定リンクを確認できませんでした。')
    mfaRequired=result.mfa_required;document.getElementById('recovery-factor').hidden=!mfaRequired;form.elements.code.disabled=!mfaRequired;form.elements.code.required=mfaRequired
    form.hidden=false;message(mfaRequired?'認証アプリの現在の6桁コードもご用意ください。':'新しいパスワードを設定してください。6桁コードは不要です。')
  }catch(error){
    const unusable=error.code==='RECOVERY_UNAVAILABLE'||error.code==='INVALID_INPUT'
    message(unusable?'このリンクは使えません。最新のリンクを開いてください。期限が切れている場合は管理者に再発行を依頼してください。':error.message,true)
    retry.hidden=!error.unknownResult&&error.status!==0&&error.status<500
  }
}
retry.onclick=()=>checkLink()
await checkLink()
form.onsubmit=async event=>{
  event.preventDefault()
  const {password,confirmation,code}=form.elements
  if(password.value!==confirmation.value){message('確認用パスワードが一致していません。',true);return}
  const button=form.querySelector('button');button.disabled=true;message('本人確認を実行しています…')
  try{
    const response=await jsonFetch('/api/v1/auth/master/recovery',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({recovery,password:password.value,...(code.value?{code:code.value}:{})})})
    const result=await response.json()
    if(!response.ok)throw apiError(response,result,'再設定を確認できませんでした。')
    form.reset();form.hidden=true;message(mfaRequired?'パスワードの再設定が完了しました。認証コードが切り替わってからログインしてください。':'パスワードの再設定が完了しました。新しいパスワードでログインできます。')
  }catch(error){message(error.unknownResult?'通信結果が確認できません。新しいパスワードでログインできるか確認してから、管理者に相談してください。':error.message,true);code.value=''}finally{button.disabled=false}
}
