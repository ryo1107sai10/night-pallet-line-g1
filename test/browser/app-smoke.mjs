import {previousCode} from '../helpers/totp.mjs'
import {randomBytes,randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:net'
import assert from 'node:assert/strict'
import EmbeddedPostgres from 'embedded-postgres'
import {Secret,TOTP} from 'otpauth'
import {createApp} from '../../dist/app.js'
import {poolFor,assertAppRole} from '../../dist/core.js'
import {bootstrap,inviteSupervisor,migrate} from '../../dist/setup.js'
import {LineAPI} from '../../dist/line.js'
import {InterviewGoogle} from '../../dist/interview-availability.js'
import {chromium,webkit} from 'playwright'
// Isolated local database and synthetic users only. No real LINE, Google or production data.
const failures=[]
const pass='Local audit only: Test pass.'
const freeport=async()=>{const p=createServer().listen(0,'127.0.0.1');await new Promise(r=>p.once('listening',r));const port=p.address().port;await new Promise(r=>p.close(r));return port}
const dbPort=await freeport(),webPort=await freeport()
const dir=await mkdtemp(join(tmpdir(),'npl-app-wide-audit-')), origin='http://127.0.0.1:'+webPort
const cfg={origin,master:randomBytes(32),external:false,automation:false}
let pg,owner,pool,server
const post=async(path,data,cookie)=>{
 const res=await fetch(origin+'/api/v1'+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','Idempotency-Key':randomUUID(),...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(data)})
 const val=await res.json();if(!res.ok)throw Error(path+': '+res.status+' '+val.message)
 return {data:val,cookie:res.headers.get('set-cookie')?.split(';')[0]}
}
const code=key=>new TOTP({secret:Secret.fromBase32(key)}).generate()
const login=async(invite,tenant,email,path)=>{
 await post('/auth/activate',{invite:invite.invite_code,password:pass,code:await previousCode(invite.setup_key)})
 return (await post(path,{tenant,email,password:pass,code:code(invite.setup_key)})).cookie
}
const pathOnly=url=>new URL(url).pathname.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi,'{id}')
try{
 pg=new EmbeddedPostgres({databaseDir:join(dir,'db'),user:'night_owner',password:'owner-test',port:dbPort,persistent:true,authMethod:'scram-sha-256',initdbFlags:['--locale=C','--encoding=UTF8'],postgresFlags:['-h','127.0.0.1','-c','unix_socket_directories='],onLog:()=>{}})
 await pg.initialise();await pg.start()
 owner=poolFor('postgresql://night_owner:owner-test@127.0.0.1:'+dbPort+'/postgres')
 await owner.query("CREATE ROLE night_app LOGIN NOBYPASSRLS PASSWORD 'app-test'")
 pool=poolFor('postgresql://night_app:app-test@127.0.0.1:'+dbPort+'/postgres')
 await migrate(owner,'night_app');await assertAppRole(pool)
 const offline=async()=>{throw new Error('This audit must not reach external providers')}
 const lineFixture=async url=>{
   const path=new URL(url).pathname
   if(path==='/v2/oauth/verify')return Response.json({client_id:'1234567890'})
   if(path==='/v2/bot/info')return Response.json({userId:'U'+'1'.repeat(32),basicId:'@fixture'})
   return offline()
 }
 server=createApp(pool,cfg,new LineAPI(lineFixture),new InterviewGoogle(cfg,undefined,offline)).listen(webPort,'127.0.0.1');await new Promise(r=>server.once('listening',r))
 const baseAgency=await bootstrap(owner,cfg,{slug:'base-agency',name:'基本代理店',email:'base@example.test'})
 const baseCookie=await login(baseAgency,'base-agency','base@example.test','/auth/login')
 const supervisor=await inviteSupervisor(owner,cfg,{slug:'audit-supervisor',name:'検証監督者',displayName:'検証監督者',email:'supervisor@example.test',agency:'base-agency'})
 const platformCookie=await login(supervisor,'audit-supervisor','supervisor@example.test','/auth/platform/login')
 const registered=(await post('/platform/agencies',{legal_name:'検証代理店',slug:'audit-agency',email:'audit-master@example.test',store_name:'UI検証A',password_only:true},platformCookie)).data
 const {tenant,store,invitation}=registered
 await post('/auth/activate',{invite:invitation.url.split('#')[1],password:pass})
 const agencyCookie=(await post('/auth/master/login',{tenant:tenant.slug,email:'audit-master@example.test',password:pass})).cookie
 const second=(await post('/stores',{name:'UI検証B',address:'東京都',business_type:'検証',responsible:'検証',timezone:'Asia/Tokyo',cutoff:'06:00'},agencyCookie)).data
 const fixtureChannel=(await post('/stores/'+store.id+'/connections',{label:'検証LINE',purpose:'recruitment',owner_name:'架空法人',messaging_id:'1234567890',account_type:'unverified',management_authority:'ローカル検証専用',channel_secret:'a'.repeat(32),token_type:'console',access_token:'fixture-token-not-real'},agencyCookie)).data
 const scope='/platform/tenants/'+tenant.id
 const q='?store='+store.id
 const setupPages=[
  ['接続設定', '/agency-line/'+q],
  ['ステップ配信', '/studio/'+q],
  ['面談管理', '/interview/staff.html'+q],
  ['応募・タグ', '/workflows/'+q+'&use=recruitment&tab=tags'],
  ['応募フォーム','/workflows/'+q+'&use=recruitment&tab=forms'],
  ['流入分析','/workflows/'+q+'&use=recruitment&tab=sources'],
  ['リッチメニュー','/workflows/'+q+'&use=recruitment&tab=rich-menus'],
 ]
 for(const [engine,name,width] of [[chromium,'Chromium',1366],[webkit,'WebKit',390]]){
  const execPath=engine===chromium?process.env.NPL_CHROMIUM_EXEC:process.env.NPL_WEBKIT_EXEC
  const browser=await engine.launch({headless:true,...(execPath?{executablePath:execPath}:{})})
  try{
   async function context(cookie){
    const ctx=await browser.newContext({viewport:{width,height:850}})
    if(cookie){const [key,val]=cookie.split('=');await ctx.addCookies([{name:key,value:val,url:origin,httpOnly:true,sameSite:'Strict'}])}
    return ctx
   }
   async function check(ctx,label,url,action){
    const page=await ctx.newPage(),errors=[],bad=[],external=[]
    page.on('pageerror',e=>errors.push(e.message.split('\n')[0].slice(0,110)))
    page.on('response',r=>{if(r.status()>=400&&r.url().startsWith(origin))bad.push(r.status()+' '+pathOnly(r.url()))})
    page.on('request',r=>{if(!r.url().startsWith(origin)&&!r.url().startsWith('data:'))external.push(new URL(r.url()).hostname)})
    try{
     await page.goto(origin+url,{waitUntil:'domcontentloaded',timeout:10000})
     await page.waitForLoadState('networkidle',{timeout:12000})
     let note=''
     if(action)try{note=String(await action(page)??'')}catch(e){note='ACTION FAIL: '+e.message.split('\n')[0].slice(0,140)}
     await page.waitForTimeout(180)
     const data=await page.evaluate(()=>({title:document.title,over:Math.max(0,document.documentElement.scrollWidth-innerWidth),notices:[...document.querySelectorAll('[role=status],#notice,#message,#agency-status,#status')].filter(n=>n.getClientRects().length).map(n=>n.textContent.trim().slice(0,100)).filter(Boolean).slice(0,4)}))
     const unexpected=bad.filter(x=>!((label.endsWith('ログイン')||label==='代理店初回登録の入口')&&x.startsWith('401 ')))
     if(errors.length||unexpected.length||external.length||data.over||note.startsWith('ACTION FAIL'))failures.push(name+' '+label)
     console.log(JSON.stringify({engine:name,label,path:pathOnly(page.url()),...data,errors:[...new Set(errors)],http:[...new Set(bad)],external:[...new Set(external)],note}))
    }catch(e){failures.push(name+' '+label);console.log(JSON.stringify({engine:name,label,error:e.message.split('\n')[0]}))}
    finally{await page.close()}
   }
   const guest=await context();await check(guest,'マスターログイン','/master/');await check(guest,'監督者ログイン','/platform/');await guest.close()
   const supervisorCtx=await context(platformCookie)
   await check(supervisorCtx,'北村代理店切替','/platform/',async page=>{
    await page.locator('#agency-select').selectOption(tenant.id)
    await page.locator('#agency-directory-detail').getByRole('button',{name:'店舗管理を開く',exact:true}).first().click()
    await page.waitForURL('**'+scope+'/master/**',{timeout:5000})
    await page.locator('#workspace').waitFor({state:'visible'});return await page.locator('#tenant-name').textContent()
   })
   for(const [label,path] of [['北村 店舗管理','/master/'+q],['北村 ステップ','/studio/'+q],['北村 面談','/interview/staff.html'+q],['北村 応募','/workflows/'+q+'&use=recruitment&tab=forms'],['北村 顧客台帳','/operations/'+q]])await check(supervisorCtx,label,scope+path)
   await check(supervisorCtx,'北村 ツアー編集','/platform/tours/')
   await check(supervisorCtx,'北村 LINE友だち追加リンク入力',scope+'/master/'+q+'#line-register',async p=>{
     const register=p.locator('#line-register')
     await register.locator('input[placeholder="https://lin.ee/xxxx または @xxxx"]').fill('https://lin.ee/TestExample')
     const preview=register.getByRole('link',{name:'友だち追加リンクを開く',exact:true})
     assert.equal(await preview.getAttribute('href'),'https://lin.ee/TestExample')
     await register.getByLabel('チャネルアクセストークン（長期）',{exact:true}).waitFor()
     assert.equal(await register.locator('[name=provider_id]').inputValue(),'')
     assert.equal(await register.locator('[name=provider_id]').evaluate(el=>el.required),false)
     assert.equal(await register.locator('[name=messaging_id]').inputValue(),'')
     await register.locator('input[placeholder="https://lin.ee/xxxx または @xxxx"]').fill('https://line.me/R/ti/p/%40testshop')
     assert.equal(await preview.getAttribute('href'),'https://line.me/R/ti/p/%40testshop')
     const settings=p.locator('#line-provider-settings')
     await settings.locator('summary').click()
     await settings.locator('[name=provider_id]').fill('2000000010')
     await settings.getByRole('button',{name:'プロバイダーIDを保存'}).click()
     await p.locator('#line-provider-settings').getByText('登録済み：2000000010',{exact:true}).waitFor({state:'attached'})
     await p.locator('#line-provider-settings summary').click()
     await p.locator('#line-provider-settings [name=provider_id]').fill('')
     await p.locator('#line-provider-settings').getByRole('button',{name:'プロバイダーIDを保存'}).click()
     await p.locator('#line-provider-settings').getByText('未登録でも接続・配信できます。分かった時に追加してください。',{exact:true}).waitFor({state:'attached'})
     return 'プロバイダーID任意、長期トークン、友だち追加リンク、登録後の保存・未入力への復帰'
   })
   await check(supervisorCtx,'ピヨ丸 相談から接続解除ツアー','/platform/',async p=>{
     await p.getByRole('button',{name:'ピヨ丸に質問する'}).click()
     await p.getByRole('textbox',{name:'ピヨ丸への質問'}).fill('公式LINEの接続を解除したい')
     await p.locator('#piyo-panel').getByRole('button',{name:'送信',exact:true}).click()
     await p.locator('#piyo-panel').getByRole('button',{name:'画面ツアーを開始',exact:true}).click()
     const picker=p.getByRole('combobox',{name:'案内対象の店舗'})
     await picker.selectOption(tenant.id+':'+store.id)
     await p.getByRole('button',{name:'対象の画面を開いてツアー開始'}).click()
     await p.waitForURL('**'+scope+'/master/**',{timeout:8000})
     const tour=p.locator('#npl-tour-panel')
     await tour.getByText('ピヨ丸の画面案内',{exact:true}).waitFor()
     await tour.getByText('対象の公式LINEを確認する',{exact:true}).waitFor()
     await p.locator('#line-account-picker.npl-tour-target').waitFor()
     await tour.getByRole('button',{name:'次へ',exact:true}).click()
     await p.locator('#line-reset-shortcut.npl-tour-target').waitFor()
     assert.equal(await p.locator('#line-account-picker').inputValue(),fixtureChannel.id)
     await tour.getByRole('button',{name:'案内を終了',exact:true}).click()
     return '質問→店舗を選択→該当画面→本物の解除ボタンを強調（解除操作なし）'
   })
   await check(supervisorCtx,'ピヨ丸 Google案内を別店舗へ',scope+'/master/'+q,async p=>{
     await p.getByRole('button',{name:'ピヨ丸に質問する'}).click()
     await p.getByRole('textbox',{name:'ピヨ丸への質問'}).fill('Googleカレンダーが連携できない')
     await p.locator('#piyo-panel').getByRole('button',{name:'送信',exact:true}).click()
     await p.locator('#piyo-panel').getByRole('button',{name:'画面ツアーを開始',exact:true}).click()
     await p.getByRole('combobox',{name:'案内対象の店舗'}).selectOption(tenant.id+':'+second.id)
     await p.getByRole('button',{name:'対象の画面を開いてツアー開始'}).click()
     await p.waitForURL('**'+scope+'/interview/staff.html?**',{timeout:8000})
     assert.equal(new URL(p.url()).searchParams.get('store'),second.id)
     await p.locator('#npl-tour-panel').getByText('連携先と接続状態を確認する',{exact:true}).waitFor()
     await p.locator('#google-calendar.npl-tour-target').waitFor()
     await p.locator('#npl-tour-panel').getByRole('button',{name:'案内を終了',exact:true}).click()
     return '選んだ別店舗のGoogle連携画面へ移動'
   })
   await check(supervisorCtx,'ピヨ丸 送信履歴までツアー移動',scope+'/master/'+q,async p=>{
     await p.getByRole('button',{name:'ピヨ丸に質問する'}).click()
     await p.getByRole('textbox',{name:'ピヨ丸への質問'}).fill('LINEが届かない')
     await p.locator('#piyo-panel').getByRole('button',{name:'送信',exact:true}).click()
     await p.locator('#piyo-panel').getByRole('button',{name:'画面ツアーを開始',exact:true}).click()
     assert.equal(await p.getByRole('combobox',{name:'案内対象の店舗'}).inputValue(),tenant.id+':'+store.id)
     await p.getByRole('button',{name:'対象の画面を開いてツアー開始'}).click()
     await p.locator('#npl-tour-panel').getByText('対象公式LINEの接続状態を見る',{exact:true}).waitFor()
     await p.locator('#npl-tour-panel').getByRole('button',{name:'次へ',exact:true}).click()
     await p.locator('#npl-tour-panel').getByRole('button',{name:'次へ',exact:true}).click()
     await p.waitForURL('**'+scope+'/workflows/?**',{timeout:8000})
     assert.equal(new URL(p.url()).searchParams.get('tab'),'delivery')
     assert.equal(new URL(p.url()).searchParams.get('store'),store.id)
     await p.locator('#guide-delivery-filter.npl-tour-target').waitFor()
     await p.locator('#npl-tour-panel').getByRole('button',{name:'案内を終了',exact:true}).click()
     return '複数ページのツアーで送信履歴タブへ自動移動'
   })
   await supervisorCtx.close()
   const agencyCtx=await context(agencyCookie)
   await check(agencyCtx,'エール初心者モード','/master/'+q,async p=>{
    await p.locator('#agency-store').waitFor({state:'visible',timeout:5000})
    await p.locator('#agency-store').selectOption(second.id)
    await p.waitForTimeout(220)
    return await p.locator('#agency-store').inputValue()===second.id?'店舗切替OK':'店舗切替NG'
   })
   await check(agencyCtx,'エール詳細モード','/master/'+q+'&mode=detail',async p=>{
     assert.equal(await p.locator('#line-reset').count(),0)
     assert.equal(await p.locator('#line-reset-shortcut').count(),0)
     assert.equal(await p.locator('#piyo-launcher').count(),0)
     assert.equal(await p.locator('#npl-tour').count(),0)
     return '解除は監督者のみ'
   })
   for(const [label,path] of setupPages)await check(agencyCtx,'エール '+label,path,label==='接続設定'?async p=>{
     const register=p.locator('#line-register'),preview=p.locator('#friend-add-link')
     assert.equal(await preview.isVisible(),false)
     await register.locator('#basic-id').fill('https://lin.ee/TestExample')
     assert.equal(await preview.getAttribute('href'),'https://lin.ee/TestExample')
     await register.getByLabel('チャネルアクセストークン（長期）',{exact:true}).waitFor()
     assert.equal(await register.locator('[name=provider_id]').inputValue(),'')
     assert.equal(await register.locator('[name=provider_id]').evaluate(el=>el.required),false)
     assert.equal(await register.locator('[name=messaging_id]').inputValue(),'')
     await register.locator('#basic-id').fill('@testshop')
     assert.equal(await preview.getAttribute('href'),'https://line.me/R/ti/p/%40testshop')
     const settings=p.locator('#line-provider-settings')
     await settings.locator('summary').click()
     await settings.locator('[name=provider_id]').fill('2000000010')
     await settings.getByRole('button',{name:'プロバイダーIDを保存'}).click()
     await p.locator('#line-provider-settings').getByText('登録済み：2000000010',{exact:true}).waitFor({state:'attached'})
     await p.locator('#line-provider-settings summary').click()
     await p.locator('#line-provider-settings [name=provider_id]').fill('')
     await p.locator('#line-provider-settings').getByRole('button',{name:'プロバイダーIDを保存'}).click()
     await p.locator('#line-provider-settings').getByText('未登録でも接続・配信できます。分かった時に追加してください。',{exact:true}).waitFor({state:'attached'})
     return '友だち追加リンク、長期トークン、プロバイダーID任意・後から保存'
   }:undefined)
   // Use browser controls for real local writes; no approved live delivery.
   if(engine===chromium){
     await check(agencyCtx,'基本ステップの下書き保存','/studio/'+q,async p=>{
       await p.locator('#guide .guide-line').first().waitFor()
       await p.getByRole('button',{name:'基本の型を編集',exact:true}).click()
       const save=p.getByRole('button',{name:'店舗の下書きに保存',exact:true})
       await save.waitFor({state:'visible'})
       await p.getByText('4　年齢を聞く（自由入力）',{exact:true}).waitFor({state:'visible'})
       assert.equal(await p.locator('.intake-age-options').count(),0)
       await p.locator('.intake-preview').getByText('25さいです！',{exact:true}).waitFor()
       const saved=p.waitForResponse(r=>r.request().method()==='PUT'&&r.url().includes('/recruitment-intake'))
       await save.click();assert.equal((await saved).ok(),true)
       await p.getByRole('button',{name:'この型を公開する',exact:true}).waitFor({state:'visible'})
       assert.equal(await p.getByRole('button',{name:'この型を公開する',exact:true}).isDisabled(),true)
       return '下書き保存・未確認配信の公開防止'
     })
     await check(agencyCtx,'エール 再案内の作成・テスト・承認・隔離DBへの公開','/studio/'+q,async p=>{
       p.setDefaultTimeout(8000)
       const dialog=p.locator('#dialog[open]')
       const click=name=>dialog.getByRole('button',{name,exact:true}).click()
       await p.locator('#guide').getByRole('button',{name:'未予約の人に再案内',exact:true}).click()
       await click('下書きを保存してテストへ')
       await click('シミュレーションを実行')
       await click('公開内容を確認する')
       await dialog.getByText(/公開と同時に承認を記録します/).waitFor()
       await click('公開版を保存（配信準備要確認）')
       await click('配信の全体に戻る')
       await p.reload()
       const row=p.locator('.guide-flow').filter({hasText:'未予約の人に再案内'})
       await row.getByText('公開中',{exact:true}).waitFor()
       await row.getByText(/作成者 自分/).waitFor()
       await row.locator('summary').first().click()
       await row.getByText(/予約済み → 送らず終了/).waitFor()
       return '公開版の永続化と分岐を確認。外部配信は無効'
     })
     await check(agencyCtx,'対面面談枠の登録','/interview/staff.html'+q,async p=>{
       const f=p.locator('#new-slot');await f.waitFor({state:'visible'})
       await f.locator('select[name=channel]').selectOption(fixtureChannel.id)
       const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(Date.now()+3*86400000))
       await f.locator('input[name=date]').fill(day)
       await f.locator('select[name=time]').selectOption({label:'18:00'})
       await f.locator('input[name=instructions]').fill('架空の会場案内')
       await f.locator('input[name=published]').setChecked(false)
       const saved=p.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/interviews/slots'))
       await f.locator('button[type=submit]').click();assert.equal((await saved).ok(),true)
       await p.locator('#notice').filter({hasText:'面談枠を登録しました'}).waitFor()
       const cell=p.locator('#staff-week').getByRole('button',{name:day+' 18:00 非公開',exact:true})
       await cell.waitFor();assert.equal(await cell.innerText(),'×');await cell.click()
       await p.locator('#slots summary').filter({hasText:'公開する'}).waitFor()
       await p.locator('#staff-week').getByRole('button',{name:'次の週 ›',exact:true}).click()
       await cell.waitFor({state:'detached'})
       await p.locator('#staff-week').getByRole('button',{name:'‹ 前の週',exact:true}).click()
       await cell.waitFor();await cell.click()
       await p.locator('#slots summary').filter({hasText:'公開する'}).click()
       await p.locator('#slots textarea[name=reason]').fill('検証のため公開')
       await p.locator('#slots').getByRole('button',{name:'公開して保存',exact:true}).click()
       await p.locator('#notice').filter({hasText:'公開状態を変更しました。'}).waitFor()
       await p.locator('#open-interview-history').click()
       await p.locator('#interview-history').getByText('理由：検証のため公開',{exact:true}).waitFor()
       await p.locator('#interview-history').getByText(/担当者：audit-master@example.test/).first().waitFor()
       return '週間カレンダー・前後週切替・公開変更理由と操作担当者の監査履歴'
     })
   }
   await agencyCtx.close()
   const userCtx=await context()
   await check(userCtx,'エール パスワードのみの実画面ログイン','/master/',async p=>{
     await p.locator('#login [name=tenant]').fill(tenant.slug)
     await p.locator('#login [name=email]').fill('audit-master@example.test')
     await p.locator('#login [name=password]').fill(pass)
     assert.equal(await p.locator('#login-factor').isVisible(),false)
     await p.locator('#login button[type=submit]').click()
     await p.locator('#agency-store').waitFor({state:'visible',timeout:8000})
     return 'ログイン成功'
   })
   await userCtx.close()
   const conflictCtx=await context(agencyCookie),a=await conflictCtx.newPage(),b=await conflictCtx.newPage()
   try{
     const url=origin+'/master/'+q+'&mode=detail'
     for(const p of [a,b]){
       await p.goto(url);await p.locator('#agency-store-setup').waitFor({state:'visible',timeout:5000})
       await p.locator('#agency-store-features').locator('..').locator('summary').click()
     }
     const formA=a.locator('#agency-store-features'),formB=b.locator('#agency-store-features')
     const beforeA=await formA.locator('input[name=forms_enabled]').isChecked()
     const beforeB=await formB.locator('input[name=sources_enabled]').isChecked()
     const save=async(p,form)=>{const response=p.waitForResponse(r=>r.request().method()==='PATCH'&&r.url().endsWith('/recruitment/setup/features'));await form.locator('button[type=submit]').click();return (await response).status()}
     await formA.locator('input[name=forms_enabled]').setChecked(!beforeA)
     assert.equal(await save(a,formA),200)
     await formB.locator('input[name=sources_enabled]').setChecked(!beforeB)
     assert.equal(await save(b,formB),409)
     const recovery=b.locator('#agency-save-recovery')
     await recovery.getByRole('button',{name:'入力を戻して確認する'}).waitFor({state:'visible'})
     await recovery.getByRole('button',{name:'入力を戻して確認する'}).click()
     assert.equal(await formB.locator('input[name=forms_enabled]').isChecked(),!beforeA)
     assert.equal(await formB.locator('input[name=sources_enabled]').isChecked(),!beforeB)
     assert.equal(await save(b,formB),200)
     console.log(name+': concurrent update recovery and preservation of other changes passed')
   }finally{await conflictCtx.close()}
   const inviteCtx=await context()
   try{
     const slug='invite-'+(engine===chromium?'chromium':'webkit')
     const fresh=(await post('/platform/agencies',{legal_name:'新規検証代理店',slug,email:slug+'@example.test',password_only:true},platformCookie)).data
     await check(inviteCtx,'代理店初回登録の入口','/master/',async p=>{
       await p.getByRole('button',{name:'招待リンクで初回登録'}).click()
       assert.equal(await p.locator('#agency-invite-help').isVisible(),true)
       assert.equal(await p.locator('#activate').isVisible(),false)
       await p.locator('#agency-invite-form [name=url]').fill(fresh.invitation.url)
       await p.getByRole('button',{name:'招待リンクを開く',exact:true}).click()
       await p.locator('#enrollment-form').waitFor({state:'visible'})
       assert.equal(await p.locator('#enrollment-factor').isVisible(),false)
       await p.locator('#enrollment-form [name=password]').fill(pass)
       await p.locator('#enrollment-form [name=confirmation]').fill(pass)
       await p.getByRole('button',{name:'本人の登録を完了する'}).click()
       await p.locator('#enrollment-notice').filter({hasText:'本人の登録が完了しました'}).waitFor()
       return '個別招待から6桁コードなしで本人登録成功'
     })
   }finally{await inviteCtx.close()}
   // Both layouts validate and cancel. Only the last browser disconnects
   // the disposable fixture so the other checks can still use it.
   {
     const resetCtx=await context(platformCookie)
     try{
       await check(resetCtx,'北村 LINE連携解除・初期化',scope+'/master/'+q,async p=>{
         const panel=p.locator('#line-reset')
         const reason=panel.locator('input[name=reason]')
         const confirmation=panel.locator('input[name=confirmation]')
         const hint=panel.locator('#line-reset-hint')
         const submit=panel.getByRole('button',{name:'連携解除・初期化を確定'})
         let requests=0,dialogs=0
         p.on('request',r=>{if(r.method()==='POST' && r.url().endsWith('/reset'))requests++})
         await p.getByRole('button',{name:'公式LINEの接続を解除する',exact:true}).click()
         assert.equal(await panel.evaluate(el=>el.open),true)
         assert.equal(await p.locator('#line-account-picker').inputValue(),fixtureChannel.id)
         assert.equal(await submit.isDisabled(),true)
         assert.equal(await submit.evaluate(b=>getComputedStyle(b).backgroundColor),'rgb(229, 231, 235)')
         await confirmation.fill('連携解除')
         for(const invalid of ['','　 ','あ'.repeat(201)]){
           await reason.fill(invalid)
           assert.equal(await submit.isDisabled(),true)
           assert.match(await hint.textContent(),/解除する理由/)
         }
         await reason.fill('ブラウザー検証')
         assert.equal(await submit.isEnabled(),true)
         for(const typo of ['連携解','連携解除 ','連係解除']){
           await confirmation.fill(typo)
           assert.equal(await submit.isDisabled(),true)
           assert.equal(await confirmation.getAttribute('aria-invalid'),'true')
           assert.equal(await hint.isVisible(),true)
           assert.equal(await hint.evaluate(h=>getComputedStyle(h).color),'rgb(171, 32, 48)')
           assert.match(await hint.textContent(),/「連携解除」/)
         }
         assert.match(await hint.textContent(),/2文字目は「携」/)
         assert.equal(await confirmation.getAttribute('aria-describedby'),'line-reset-hint')
         await confirmation.press('Enter')
         assert.equal(requests,0)
         await confirmation.dispatchEvent('compositionstart')
         await confirmation.fill('連携解除')
         assert.equal(await submit.isDisabled(),true)
         await confirmation.dispatchEvent('compositionend')
         assert.equal(await submit.isEnabled(),true)
         assert.equal(await confirmation.getAttribute('aria-invalid'),'false')
         assert.equal(await submit.evaluate(b=>getComputedStyle(b).backgroundColor),'rgb(148, 46, 60)')
         p.once('dialog',dialog=>{dialogs++;return dialog.dismiss()})
         await submit.click()
         await panel.getByText('連携解除をキャンセルしました。').waitFor()
         assert.equal(dialogs,1)
         assert.equal(requests,0)
         assert.equal(await submit.isEnabled(),true)
         if(engine!==webkit)return '誤字と理由の検証・変換中・取消で送信なし'
         p.once('dialog',dialog=>dialog.accept())
         await submit.click()
         await p.getByText('この店舗に公式アカウントが登録されていません。',{exact:true}).waitFor()
         assert.equal(requests,1)
         assert.equal(await p.locator('#line-reset').count(),0)
         await p.getByText('解除済みの公式LINE（履歴）',{exact:true}).click()
         await p.getByText('検証LINE · @fixture',{exact:false}).waitFor({state:'visible'})
         return '実操作で解除・初回登録に復帰'
       })
     }finally{await resetCtx.close()}
   }
  }finally{await browser.close()}
 }
 assert.deepEqual(failures,[],'Browser smoke failures')
}finally{
 if(server)await new Promise(r=>server.close(r))
 await Promise.allSettled([pool?.end(),owner?.end()])
 if(pg)await pg.stop()
 await rm(dir,{recursive:true,force:true})
}
