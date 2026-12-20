const consoleHome = 'https://developers.line.biz/console/'
const managerHome = 'https://manager.line.biz/'
const plain = value => typeof value==='string'||typeof value==='number' ? String(value).normalize('NFKC').trim() : ''
const numeric = value => /^\d{5,20}$/.test(value) ? value : ''

function officialPath(value,origin) {
  try {
    const url=new URL(value)
    // Never use the pasted URL itself as a link. Only extract non-secret IDs
    // from an exact official HTTPS origin and rebuild a known destination.
    return url.origin===origin&&!url.username&&!url.password?url.pathname:''
  } catch {return ''}
}

export function lineConsoleId(value,type) {
  if(!['provider','channel'].includes(type))return ''
  const input=plain(value)
  if(numeric(input))return input
  const path=officialPath(input,'https://developers.line.biz')
  const match=new RegExp('^/console/'+type+'/(\\d{5,20})(?:/[a-zA-Z0-9_-]+)?/?$').exec(path)
  return match?.[1]??''
}

// Optional metadata: blank is valid; a non-blank value must identify a provider.
export function optionalProviderId(value) {
  const input=plain(value)
  if(!input)return null
  const id=lineConsoleId(input,'provider')
  if(!id)throw new Error('プロバイダーIDを入力する場合は、数字またはLINE Developersのプロバイダー設定URLを入力してください。')
  return id
}

export function lineBasicId(value) {
  const input=plain(value)
  if(/^@?[a-zA-Z0-9._-]{1,30}$/.test(input))return input.startsWith('@')?input:'@'+input
  const friendPath=officialPath(input,'https://line.me')
  const friend=/^\/(?:R\/)?ti\/p\/(?:@|%40)([a-zA-Z0-9._-]{1,30})\/?$/i.exec(friendPath)
  if(friend)return '@'+friend[1]
  // Previously shared manager URLs remain usable as an optional hint.
  const path=officialPath(input,'https://manager.line.biz')
  const match=/^\/account\/(?:@|%40)([a-zA-Z0-9._-]{1,30})(?:\/[a-zA-Z0-9_-]+)*\/?$/i.exec(path)
  return match?'@'+match[1]:''
}

export function lineFriendAddUrl(value) {
  const input=plain(value)
  const id=lineBasicId(input)
  if(id)return 'https://line.me/R/ti/p/'+encodeURIComponent(id)
  const path=officialPath(input,'https://lin.ee')
  // The short URL is opaque and cannot be used to infer the account's
  // Basic ID, provider or channel. Never resolve it automatically.
  const short=/^\/([a-zA-Z0-9_-]{1,100})\/?$/.exec(path)
  return short?'https://lin.ee/'+short[1]:''
}

export function lineSetupLinks({provider_id, messaging_id, basic_id} = {}) {
  const provider = lineConsoleId(provider_id,'provider')
  const messaging = lineConsoleId(messaging_id,'channel')
  const basic = lineBasicId(basic_id)
  const friendAdd = lineFriendAddUrl(basic_id)
  const providerPage = provider ? consoleHome + 'provider/' + provider : consoleHome
  const messagingPage = messaging ? consoleHome + 'channel/' + messaging : ''
  return {
    manager: managerHome,
    friendAdd,
    managerMessaging: basic ? managerHome+'account/'+basic+'/setting/messaging-api' : managerHome,
    console: consoleHome,
    create: 'https://entry.line.biz/form/entry/unverified',
    provider: provider ? providerPage + '/settings' : consoleHome,
    messagingBasics: messagingPage || providerPage,
    messagingSettings: messagingPage ? messagingPage + '/messaging-api' : providerPage,
    enableHelp:'https://www.lycbiz.com/jp/manual/OfficialAccountManager/account-settings_messaging_api/',
    permissionsHelp:'https://www.lycbiz.com/jp/manual/OfficialAccountManager/account-settings_permission/',
    responseHelp:'https://www.lycbiz.com/jp/manual/OfficialAccountManager/account-settings_response/',
    secretHelp:'https://developers.line.biz/ja/docs/messaging-api/verify-webhook-signature/',
    tokenHelp:'https://developers.line.biz/ja/docs/basics/channel-access-token/',
    webhookHelp:'https://developers.line.biz/ja/docs/messaging-api/building-bot/',
    hasProvider:!!provider,hasMessaging:!!messaging,hasBasic:!!basic,
  }
}

// Only combine facts the operator is explicitly attesting to. Keep partially
// verified legacy records separate so an unrelated save cannot unset a flag.
export function lineAttestations(checks){
  const list=[]
  function group(keys,label,individual){
    if(keys.length>1&&!!checks[keys[0]]!==!!checks[keys[1]]){
      keys.forEach((k,i)=>group([k],individual[i]));return
    }
    list.push({keys,label,name:keys[0],checked:keys.every(k=>checks[k]===true),
      disabled:checks.send_accepted!==true&&keys.some(k=>k==='delivery_confirmed'||k==='non_developer')})
  }
  group(['ownership_verified','provider_verified'],'公式LINEの管理権限とチャネルの所属先を確認した',['公式LINEの管理権限を確認した','チャネルの所属先を確認した'])
  group(['redelivery_enabled'],'Webhookの再送を有効にした')
  group(['auto_reply_checked'],'自動応答が重複しないことを確認した')
  group(['non_developer','delivery_confirmed'],'管理・開発権限のない一般LINEでテストメッセージを受信した',['管理・開発権限のない一般LINEで確認した','テストメッセージが端末に届いた'])
  return list
}
export function lineRecord(channel,data){
  const values={non_developer:false,delivery_confirmed:false}
  for(const {name,keys,disabled} of lineAttestations(channel.checks))
    for(const key of keys)values[key]=disabled?channel.checks[key]===true:data[name]==='on'
  const reason=data.reason?.trim()||(values.delivery_confirmed?'公式LINEの設定と端末への到着を記録':'公式LINEの設定確認')
  return {...values,reason,revision:channel.revision}
}
export async function recordAndVerify(channel,prefix,call,data){
  const body=lineRecord(channel,data)
  let latest=await call(prefix+'/console','PATCH',body)
  if(!body.ownership_verified||!body.provider_verified||!body.redelivery_enabled||!body.auto_reply_checked)
    return '設定を保存しました。未確認の項目があります。'
  for(const item of ['token','webhook']){
    const key=item+'_verified'
    if(latest.checks?.[key])continue
    const label=item==='token'?'トークン':'Webhook'
    try{latest=await call(prefix+'/check-'+item,'POST',{revision:latest.revision})}
    catch{return '設定を保存しました。'+label+'の照合結果が不明です。最新の状態を取得してください。'}
    if(!latest.checks?.[key])return '設定を保存しました。'+label+'の設定を見直し、再確認してください。'
  }
  if(body.delivery_confirmed&&body.non_developer)return '端末への到着を保存しました。'
  if(latest.checks?.send_accepted)return '設定を保存しました。一般LINEで受信したら、最後の確認を保存してください。'
  return '設定を保存し、接続を照合しました。実機テストに進んでください。'
}
