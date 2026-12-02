import express from 'express'
import {chromium,webkit,devices} from 'playwright'
import {deriveInterviewHours} from '../../public/interview/hours.mjs'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
const app=express(),consent=express(),publicDir=resolve('public')
const store='f5000000-1234-4000-9000-000000000001'
const now=new Date(),today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'}).format(now)
const a='A'.repeat(43),b='B'.repeat(43),primary='calendar-test@example.test'
let connected=false,complete=0,attempts=[],calendarRequest=null,delegateDone=0,eventsMode=false,eventsLinked=false
let hours={start:1080,end:1440,revision:1},businessHours={mode:'manual',open:null,close:null,before:60,after:60},hoursPayload
const requestToken='C'.repeat(43),delegateState='D'.repeat(43)
app.use(express.json())
app.use('/static',express.static(publicDir));app.use('/studio',express.static(publicDir+'/studio'));app.use('/interview',express.static(publicDir+'/interview'))
app.get('/calendar-setup/',(_req,res)=>res.sendFile(publicDir+'/interview/calendar-setup.html'))
app.get('/calendar-connect/',(_req,res)=>res.sendFile(publicDir+'/interview/calendar-connect.html'))
app.get('/start',(req,res)=>{res.set('Set-Cookie','night_session=mock-safari; Path=/; HttpOnly; SameSite=Strict');res.redirect('/interview/staff.html?store='+store)})
app.get('/api/v1/session',(req,res)=>res.json({actor:{agency:true,platform:false,role:'admin'},stores:[{id:store,name:'Safari検証用',timezone:'Asia/Tokyo'}]}))
const root='/api/v1/stores/'+store+'/interviews'
app.get(root,(req,res)=>res.json({channels:[{id:store,label:'テストLINE'}],slots:[],hours,business_hours:businessHours,today,interviews_enabled:true,hosts:[],interviewers_enabled:false,holidays_closed:false,recurring:[],abuse:[],can_restrict:true}))
app.patch(root+'/hours',(req,res)=>{
 hoursPayload=req.body
 assert.equal(req.body.revision,hours.revision)
 const derived=req.body.mode==='business'?deriveInterviewHours(req.body.business):{start:req.body.start,end:req.body.end}
 hours={...derived,revision:hours.revision+1}
 businessHours={...businessHours,...req.body.business,mode:req.body.mode}
 res.json(hours)
})
app.get(root+'/availability',(req,res)=>res.json({google:{configured:true,connected,calendar_id:connected?primary:null,shared:true},google_enabled:true,managed_calendar_account:'calendar-test@example.test',calendar_picker_available:true,google_write_enabled:false,managed_calendar_linked:connected,primary_oauth:connected,calendar_request:calendarRequest,events_oauth_available:eventsMode,events_oauth:eventsLinked,google_write_granted:eventsLinked,blocks:[]}))
let base,external
function oauthUrl(state){return external+'/authorize?state='+store+'.'+state}
app.post(root+'/availability/google/events',(_req,res)=>res.json({url:oauthUrl('E'.repeat(43))}))
app.post(root+'/availability/google/discover',(req,res)=>res.json({url:oauthUrl(a)}))
app.post(root+'/availability/google/primary',(req,res)=>{assert.equal(req.body.calendar_id,primary);res.json({url:oauthUrl(b)})})
app.post(root+'/availability/google/complete',(req,res)=>{
 attempts.push({cookie:!!req.headers.cookie?.includes('night_session=mock-safari'),state:req.body.state===a?'discover':'primary'})
 if(!req.headers.cookie?.includes('night_session=mock-safari'))return res.status(401).json({message:'検証セッションなし'})
 if(req.body.state===a){complete++;return res.json({store_name:'Safari検証用',account:'dummy-share@example.test',calendars:[{id:primary,name:'テストアカウント',primary:true,can_share:true,primary_selection:'mock-proof'},{id:'demo@group.calendar.google.com',name:'店舗専用',can_share:true}]})}
 if(req.body.state===b){connected=true;complete++;return res.json({connected:true})}
 if(req.body.state==='E'.repeat(43)){eventsLinked=true;connected=true;return res.json({connected:true,oauth_events:true})}
 return res.status(400).json({message:'invalid state'})
})
app.post(root+'/availability/google/request',(req,res)=>{
 assert.equal(req.body.email,primary)
 calendarRequest={status:'waiting',email:primary,want_write:req.body.want_write,oauth_events:eventsMode&&req.body.want_write,expires_at:new Date(Date.now()+86400000).toISOString(),url:base+'/calendar-connect/#'+requestToken}
 res.status(201).json(calendarRequest)
})
app.post('/api/v1/calendar-connect/info',(req,res)=>{
 assert.equal(req.body.token,requestToken)
 assert.ok(!req.headers.cookie?.includes('night_session'))
 if(calendarRequest.status==='completed')return res.status(410).json({message:'使用済みのリンク'})
 res.json({store_name:'Safari検証用',account_hint:'c***@example.test',want_write:calendarRequest.want_write,oauth_events:calendarRequest.oauth_events,expires_at:calendarRequest.expires_at})
})
app.post('/api/v1/calendar-connect/start',(req,res)=>{
 assert.equal(req.body.token,requestToken)
 assert.ok(!req.headers.cookie?.includes('night_session'))
 res.set('Set-Cookie','night_calendar_request=mock-request; Path=/api/v1/calendar-connect; HttpOnly; SameSite=Lax')
 res.json({url:external+'/authorize?state=request.'+delegateState})
})
const picker={store_name:'Safari検証用',account_hint:'c***@example.test',account:'dummy-share@example.test',calendars:[{choice:0,id:primary,name:'テストアカウント',primary:true},{choice:1,id:'demo@group.calendar.google.com',name:'店舗専用',primary:false}]}
app.post('/api/v1/calendar-connect/return',(req,res)=>{
 assert.equal(req.body.state,delegateState)
 assert.ok(req.headers.cookie?.includes('night_calendar_request=mock-request'))
 assert.ok(!req.headers.cookie?.includes('night_session'))
 calendarRequest.status='choosing'
 res.json({...picker,want_write:calendarRequest.want_write,oauth_events:calendarRequest.oauth_events})
})
app.post('/api/v1/calendar-connect/picker',(req,res)=>{
 assert.ok(req.headers.cookie?.includes('night_calendar_request=mock-request'))
 res.json({...picker,want_write:calendarRequest.want_write,oauth_events:calendarRequest.oauth_events})
})
app.post('/api/v1/calendar-connect/complete',(req,res)=>{
 assert.equal(req.body.choice,1)
 assert.ok(req.headers.cookie?.includes('night_calendar_request=mock-request'))
 delegateDone++;calendarRequest.status='completed';calendarRequest.url=null;calendarRequest.completed_at=new Date().toISOString()
 res.json({connected:true,write_granted:calendarRequest.want_write})
})
consent.get('/authorize',(req,res)=>res.send('<!doctype html><meta charset="utf-8"><title>検証用の外部認証画面</title><h1>模擬Google認証（実際のGoogleとは通信しません）</h1><a href="'+base+'/interview/google-return.html?state='+encodeURIComponent(req.query.state)+'&code=mock-code">許可する</a>'))
const s=app.listen(0,'127.0.0.1'),g=consent.listen(0,'127.0.0.1')
await Promise.all([new Promise(r=>s.once('listening',r)),new Promise(r=>g.once('listening',r))])
base='http://127.0.0.1:'+s.address().port;external='http://localhost:'+g.address().port
let browser
try{
 browser=await webkit.launch({headless:true,...(process.env.NPL_WEBKIT_EXEC?{executablePath:process.env.NPL_WEBKIT_EXEC}:{})})
 const context=await browser.newContext({...devices['iPhone 13'],ignoreHTTPSErrors:false})
 const page=await context.newPage();const errs=[];page.on('pageerror',e=>errs.push(e.message))
 await page.goto(base+'/start')
 const editor=page.locator('#interview-hours')
 const open=editor.locator('select[name=business_open]'),close=editor.locator('select[name=business_close]')
 await open.waitFor()
 assert.equal(await editor.locator('select[name=before_open]').inputValue(),'60')
 assert.equal(await editor.locator('select[name=after_close]').inputValue(),'60')
 await open.selectOption('1080')
 await close.selectOption('1560')
 await editor.getByText('面接受付時間（自動）：17:00〜27:00（翌03:00）',{exact:true}).waitFor()
 await editor.locator('select[name=before_open]').selectOption('120')
 await editor.locator('select[name=after_close]').selectOption('120')
 await editor.getByText('面接受付時間（自動）：16:00〜28:00（翌04:00）',{exact:true}).waitFor()
 await editor.getByRole('button',{name:'受付時間を保存する'}).click()
 await page.getByText('受付時間を保存しました。',{exact:true}).waitFor()
 assert.deepEqual(hoursPayload.business,{open:1080,close:1560,before:120,after:120})
 assert.equal(hoursPayload.mode,'business')
 assert.ok(await page.locator('#new-slot select[name=time] option[value="25:00"]').count())
 assert.equal(await page.locator('#batch-form select[name=end]').inputValue(),'1680')
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
 console.log('WebKit / iPhone: business hours, 1h default, 2h adjustment, overnight single/batch slot options and save verified.')
 await page.getByRole('button',{name:'Googleからカレンダーを選ぶ'}).click()
 await page.getByRole('link',{name:'許可する'}).click()
 await page.getByRole('heading',{name:'連携するカレンダーを選ぶ'}).waitFor()
 assert.equal(await page.locator('#google-calendar-choice').inputValue(),'')
 assert.equal(await page.getByRole('button',{name:'空き時間を確認して連携する'}).isDisabled(),true)
 await page.locator('#google-calendar-choice').selectOption(primary)
 assert.ok(await page.getByText('メインカレンダーに連携します',{exact:true}).isVisible())
 await page.getByRole('button',{name:'Googleで許可して連携する'}).click()
 await page.getByRole('link',{name:'許可する'}).click()
 await page.getByText('メインカレンダー連携済み · Googleの空き時間を直接照合しています。',{exact:true}).waitFor()
 assert.equal(complete,2);assert.ok(attempts.every(x=>x.cookie));assert.deepEqual(errs,[])
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
 console.log('WebKit / iPhone viewport: two external redirects, session preserved, main calendar selected, callback success and narrow viewport verified; MOCK only.')
 await page.goto(base+'/calendar-setup/?store='+store)
 const manager=page.locator('#google-calendar-request')
 await manager.getByLabel('連携する方のGoogleメールアドレス').fill(primary)
 await manager.getByRole('button',{name:'Googleカレンダー連携依頼リンクを発行'}).click()
 const link=manager.getByLabel('店舗責任者へ送る専用リンク')
 await link.waitFor()
 const invite=await link.inputValue()
 const recipient=await browser.newContext({...devices['iPhone 13']})
 const phone=await recipient.newPage(),phoneErrors=[];phone.on('pageerror',e=>phoneErrors.push(e.message))
 await phone.goto(invite)
 await phone.getByRole('button',{name:'Googleでログイン'}).click()
 await phone.getByRole('link',{name:'許可する'}).click()
 await phone.getByRole('heading',{name:'連携するカレンダーを選ぶ'}).waitFor()
 await phone.reload()
 await phone.getByRole('heading',{name:'連携するカレンダーを選ぶ'}).waitFor()
 assert.equal(await phone.getByRole('button',{name:'このカレンダーを連携する'}).isDisabled(),true)
 await phone.getByLabel('Googleカレンダー',{exact:true}).selectOption('1')
 await phone.getByRole('button',{name:'このカレンダーを連携する'}).click()
 await phone.getByRole('heading',{name:'設定完了'}).waitFor()
 assert.equal(await phone.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
 assert.deepEqual(phoneErrors,[])
 await manager.getByRole('button',{name:'接続状況を更新'}).click()
 await manager.getByText('連携完了',{exact:false}).first().waitFor()
 assert.equal(delegateDone,1)
 await recipient.close()
 console.log('WebKit: delegated link issuance, recipient without admin login, OAuth return, reload, selection and completion verified; MOCK only.')
 // Desktop and embedded browser behavior use an independent recipient.
 calendarRequest={status:'waiting',email:primary,want_write:true,expires_at:new Date(Date.now()+86400000).toISOString(),url:invite}
 const chromiumBrowser=await chromium.launch({headless:true,...(process.env.NPL_CHROMIUM_EXEC?{executablePath:process.env.NPL_CHROMIUM_EXEC}:{})})
 try{
  const desktop=await chromiumBrowser.newPage({viewport:{width:1280,height:800}})
  await desktop.goto(invite)
  await desktop.getByRole('button',{name:'Googleでログイン'}).click()
  await desktop.getByRole('link',{name:'許可する'}).click()
  await desktop.getByRole('heading',{name:'連携するカレンダーを選ぶ'}).waitFor()
  await desktop.getByLabel('Googleカレンダー',{exact:true}).selectOption('1')
  await desktop.getByRole('heading',{name:'共有設定が必要な場合'}).waitFor()
  assert.ok(await desktop.getByRole('link',{name:/選んだカレンダーの設定と共有を開く/}).isVisible())
  await desktop.getByRole('button',{name:'このカレンダーを連携する'}).click()
  await desktop.getByRole('heading',{name:'設定完了'}).waitFor()
  assert.equal(delegateDone,2)
  calendarRequest.status='waiting'
  const embedded=await chromiumBrowser.newPage({userAgent:'Mozilla/5.0 iPhone Line/14.5.0',viewport:{width:390,height:844}})
  await embedded.goto(invite)
  await embedded.getByRole('heading',{name:'Safari・Chromeで開いてください'}).waitFor()
  assert.equal(await embedded.getByRole('button',{name:'Googleでログイン'}).count(),0)
  assert.equal(await embedded.getByLabel('依頼リンク').inputValue(),invite)
  console.log('Chromium: desktop delegated write setup and embedded-browser external opening guidance verified; MOCK only.')
  eventsMode=true;eventsLinked=false;calendarRequest=null
  const managerPage=await chromiumBrowser.newPage({viewport:{width:1280,height:800}})
  await managerPage.goto(base+'/start')
  await managerPage.getByRole('button',{name:'Googleカレンダーと連携',exact:true}).click()
  await managerPage.getByRole('link',{name:'許可する'}).click()
  await managerPage.getByRole('button',{name:'Googleカレンダーと再連携'}).waitFor()
  assert.equal(await managerPage.getByText('予約をGoogleカレンダーにも自動登録する',{exact:true}).count(),0)
  await managerPage.goto(base+'/calendar-setup/?store='+store)
  const card=managerPage.locator('#google-calendar-request')
  await card.getByLabel('連携する方のGoogleメールアドレス').fill(primary)
  assert.ok(await card.getByLabel('面談予約をGoogleにも登録する').isChecked())
  await card.getByRole('button',{name:'Googleカレンダー連携依頼リンクを発行'}).click()
  const invite2=await card.getByLabel('店舗責任者へ送る専用リンク').inputValue()
  const recipient2=await chromiumBrowser.newContext()
  const person=await recipient2.newPage()
  await person.goto(invite2)
  await person.getByRole('button',{name:'Googleでログイン'}).click()
  await person.getByRole('link',{name:'許可する'}).click()
  await person.getByRole('heading',{name:'連携するカレンダーを選ぶ'}).waitFor()
  await person.getByLabel('Googleカレンダー',{exact:true}).selectOption('1')
  assert.ok(await person.getByText('Google本人の予定編集権限で連携します').isVisible())
  assert.equal(await person.getByRole('heading',{name:'共有設定が必要な場合'}).count(),0)
  await person.getByRole('button',{name:'このカレンダーを連携する'}).click()
  await person.getByRole('heading',{name:'設定完了'}).waitFor()
  console.log('Chromium: new OAuth connection and external delegated UI without sharing settings verified; MOCK only.')
  await recipient2.close()

 }finally{await chromiumBrowser.close()}

}finally{if(browser)await browser.close();s.close();g.close()}
