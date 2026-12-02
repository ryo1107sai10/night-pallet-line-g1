import express from 'express'
import {webkit,devices} from 'playwright'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
const app=express(),consent=express(),publicDir=resolve('public')
const store='f5000000-1234-4000-9000-000000000001'
const now=new Date(),today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'}).format(now)
const a='A'.repeat(43),b='B'.repeat(43),primary='calendar-test@example.test'
let connected=false,complete=0,attempts=[]
app.use(express.json())
app.use('/static',express.static(publicDir));app.use('/studio',express.static(publicDir+'/studio'));app.use('/interview',express.static(publicDir+'/interview'))
app.get('/start',(req,res)=>{res.set('Set-Cookie','night_session=mock-safari; Path=/; HttpOnly; SameSite=Strict');res.redirect('/interview/staff.html?store='+store)})
app.get('/api/v1/session',(req,res)=>res.json({actor:{agency:true,platform:false,role:'admin'},stores:[{id:store,name:'Safari検証用',timezone:'Asia/Tokyo'}]}))
const root='/api/v1/stores/'+store+'/interviews'
app.get(root,(req,res)=>res.json({channels:[{id:store,label:'テストLINE'}],slots:[],hours:{start:1080,end:1440,revision:1},today,interviews_enabled:true,hosts:[],interviewers_enabled:false,holidays_closed:false,recurring:[],abuse:[],can_restrict:true}))
app.get(root+'/availability',(req,res)=>res.json({google:{configured:true,connected,calendar_id:connected?primary:null,shared:true},google_enabled:true,managed_calendar_account:'calendar-test@example.test',calendar_picker_available:true,google_write_enabled:false,managed_calendar_linked:connected,primary_oauth:connected,blocks:[]}))
let base,external
function oauthUrl(state){return external+'/authorize?state='+store+'.'+state}
app.post(root+'/availability/google/discover',(req,res)=>res.json({url:oauthUrl(a)}))
app.post(root+'/availability/google/primary',(req,res)=>{assert.equal(req.body.calendar_id,primary);res.json({url:oauthUrl(b)})})
app.post(root+'/availability/google/complete',(req,res)=>{
 attempts.push({cookie:!!req.headers.cookie?.includes('night_session=mock-safari'),state:req.body.state===a?'discover':'primary'})
 if(!req.headers.cookie?.includes('night_session=mock-safari'))return res.status(401).json({message:'検証セッションなし'})
 if(req.body.state===a){complete++;return res.json({store_name:'Safari検証用',account:'dummy-share@example.test',calendars:[{id:primary,name:'テストアカウント',primary:true,can_share:true,primary_selection:'mock-proof'},{id:'demo@group.calendar.google.com',name:'店舗専用',can_share:true}]})}
 if(req.body.state===b){connected=true;complete++;return res.json({connected:true})}
 return res.status(400).json({message:'invalid state'})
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
}finally{if(browser)await browser.close();s.close();g.close()}
