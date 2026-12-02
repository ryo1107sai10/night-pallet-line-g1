import {el,request,showError,drawPicker} from './calendar-connect-ui.mjs'
const root=document.querySelector('#connect-root'),status=document.querySelector('#connect-status')
const raw=location.hash.slice(1)
const embedded=/Line\/[\d.]+|FBAN|FBAV|Instagram|; wv\)/i.test(navigator.userAgent)
try{
  if(new URLSearchParams(location.search).get('continue')==='1'){
    drawPicker(root,status,await request('picker'))
  }else{
    if(!/^[A-Za-z0-9_-]{43}$/.test(raw))throw new Error('依頼リンクを確認できません。')
    const data=await request('info',{token:raw})
    status.textContent='指定された店舗への連携依頼です。'
    root.append(el('strong','連携先店舗：'+data.store_name,'wrap'),el('p','対象Googleアカウント：'+data.account_hint),el('p','Googleでカレンダー一覧と空き時間の参照を許可します。Night PRO LINEへの会員登録・ログインは必要ありません。'),el('p',data.oauth_events?'面談予約の登録・変更・取消もGoogleの認可で行います。共有設定は不要です。':data.want_write?'面談予定の登録も依頼されています。カレンダーを選んだ後に共有先の権限を設定します。':'今回は空き時間照合のみを設定します。'))
    if(embedded){
      root.append(el('h2','Safari・Chromeで開いてください'),el('p','右上または下のメニューから「ブラウザで開く」を選んでください。表示されない場合は、このURLをコピーしてSafariまたはChromeに貼り付けます。'))
      const copy=el('button','依頼リンクをコピー','primary');copy.type='button'
      const field=el('input');field.readOnly=true;field.value=location.href;field.setAttribute('aria-label','依頼リンク')
      copy.onclick=async()=>{try{await navigator.clipboard.writeText(field.value);status.textContent='コピーしました。SafariまたはChromeで開いてください。'}catch{field.focus();field.select()}}
      root.append(field,copy)
    }else{
      const start=el('button','Googleでログイン','primary');start.type='button'
      start.onclick=async()=>{
        start.disabled=true;status.textContent='Google認証画面を開いています…'
        try{const data=await request('start',{token:raw});history.replaceState(null,'',location.pathname);location.assign(data.url)}
        catch(error){showError(status,error);start.disabled=false}
      }
      root.append(start,el('p','Googleの認証がブロックされた場合は、通常のSafariまたはChromeで依頼リンクを開き直してください。','muted'))
    }
  }
}catch(error){showError(status,error)}
