import {jsonFetch,apiError} from './api-client.mjs'
const invite=location.hash.slice(1)
let enrollmentInfo
if(location.hash)history.replaceState(null,'',location.pathname)
const $=id=>document.getElementById(id),form=$('enrollment-form'),notice=$('enrollment-notice')
function tell(msg,error=false){notice.textContent=msg;notice.classList.toggle('error',error)}
async function post(path,data){const response=await jsonFetch('/api/v1'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});const result=await response.json();if(!response.ok)throw apiError(response,result,'招待を確認できませんでした。');return result}
async function checkLink(){
  $('enrollment-check-again').hidden=true
  if(/^[A-Za-z0-9_-]{43}$/.test(invite)){
  try{const info=await post('/auth/master/enrollment',{invite});enrollmentInfo=info;$('enrollment-identity').textContent=(info.company_name?info.company_name+' ／ ':'')+'法人ID：'+info.login_id+' ／ メール：'+info.email;$('enrollment-login').href=info.login_path??'/master/';$('enrollment-expiry').textContent='招待の有効期限：'+new Date(info.expires_at).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'});const mfa=info.mfa_required!==false;$('enrollment-factor-setup').hidden=!mfa;$('enrollment-factor').hidden=!mfa;form.elements.code.required=mfa;form.elements.code.disabled=!mfa;$('password-heading').textContent=(mfa?'3.':'2.')+' ご自身のパスワードを設定';if(mfa){$('enrollment-qr').src=info.qr;$('enrollment-key').value=info.setup_key}form.hidden=false;tell('このリンクはあなた専用です。第三者へ共有しないでください。')}
  catch(e){tell(e.message+' 期限切れの場合は発行者に再発行を依頼してください。',true);$('enrollment-check-again').hidden=!e.unknownResult&&e.status!==0&&e.status<500}
}else tell('発行された本人専用の招待リンクから開いてください。画面を更新した場合は元のリンクを開き直してください。',true)
}
$('enrollment-check-again').onclick=()=>checkLink()
await checkLink()
$('enrollment-copy').onclick=async()=>{try{await navigator.clipboard.writeText($('enrollment-key').value);tell('設定キーをコピーしました。認証アプリのキー欄に登録してください。')}catch{tell('設定キーを選択して手動でコピーしてください。')}}
form.onsubmit=async e=>{e.preventDefault();const {password,confirmation,code}=form.elements;if(password.value!==confirmation.value){tell('パスワードが一致していません。',true);return}const b=form.querySelector('[type=submit]');b.disabled=true;try{await post('/auth/activate',{invite,password:password.value,...(code.disabled?{}:{code:code.value})});form.reset();$('enrollment-key').value='';$('enrollment-qr').removeAttribute('src');form.hidden=true;tell(enrollmentInfo?.requires_approval?'本人の登録が完了しました。発行者に登録完了を連絡し、有効化後にログインしてください。':'本人の登録が完了しました。「管理画面へ」から法人ID・メール・新しいパスワード（認証アプリを設定した方は6桁コードも）でログインできます。')}catch(e){tell(e.unknownResult?'登録結果が確認できません。登録完了している可能性があります。ログインできるか確認してから発行者に相談してください。':e.message,true);code.value=''}finally{b.disabled=false}}
