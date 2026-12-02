import express from 'express'
import {chromium} from 'playwright'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
const app=express(),publicDir=resolve('public')
const id='00000000-0000-4000-8000-000000000001'
const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(Date.now()+86400000))
let rejected=false,status='pending',requested=0,hasBooking=false
app.use(express.json());app.use('/interview',express.static(publicDir+'/interview'));app.use('/static',express.static(publicDir))
app.get('/reserve/:id',(_req,res)=>res.sendFile(publicDir+'/interview/token.html'))
app.get('/api/v1/interview-link/:id/reissue-info',(_req,res)=>res.json({chat:'https://line.me/R/oaMessage/%40qa',reissue:'https://line.me/R/oaMessage/%40qa/?%E9%9D%A2%E8%AB%87%E4%BA%88%E7%B4%84'}))
app.post('/api/v1/interview-link/:id/redeem',(_req,res)=>rejected?res.status(410).json({code:'LINK_EXPIRED'}):res.json({signed_in:true}))
app.get('/api/v1/interview/calendar',(_req,res)=>res.json({store:'画面検証店舗',timezone:'Asia/Tokyo',today,hours:{start:1080,end:1440,revision:1},interviews_enabled:true,slots:[{id,starts_at:today+'T19:00:00+09:00',ends_at:today+'T19:30:00+09:00',method:'onsite',available:true}],bookings:hasBooking?[{id,slot_id:id,status:'confirmed',revision:1,starts_at:today+'T19:00:00+09:00',ends_at:today+'T19:30:00+09:00',method:'onsite',applicant_name:'',instructions:null}]:[]}))
app.get('/api/v1/interview/notices',(_req,res)=>res.json({reminders:false,waitlist_enabled:false,notices:false,waitlist:null}))
app.get('/api/v1/interview/form',(_req,res)=>res.json(null))
app.post('/api/v1/interview/bookings',(_req,res)=>{requested++;res.status(202).json({pending:true,id,expires_at:new Date(Date.now()+600000).toISOString()})})
app.get('/api/v1/interview/requests/:id',(_req,res)=>res.json({state:status,expires_at:new Date(Date.now()+600000).toISOString()}))
const server=app.listen(0,'127.0.0.1')
await new Promise(resolve=>server.once('listening',resolve))
const base='http://127.0.0.1:'+server.address().port
const browser=await chromium.launch({headless:true,...(process.env.NPL_CHROMIUM_EXEC?{executablePath:process.env.NPL_CHROMIUM_EXEC}:{})})
try{
 const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,deviceScaleFactor:1})
 await page.goto(base+'/reserve/'+id+'?t=fixture')
 await page.getByRole('button',{name:/19:00/}).first().click()
 await page.getByRole('button',{name:/確認/}).first().click()
 await page.locator('input[autocomplete=name]').fill('画面動作確認')
 await page.getByRole('button',{name:'LINEに確認を送る'}).click()
 await page.getByRole('heading',{name:'LINEで確認してください'}).waitFor()
 assert.equal(requested,1)
 assert.equal(await page.getByRole('link',{name:'LINEを開いて確認する'}).getAttribute('href'),'https://line.me/R/oaMessage/%40qa')
 assert.ok((await page.textContent('body')).includes('まだ予約は成立していません'))
 status='confirmed'
 await page.getByRole('heading',{name:'手続きが完了しました'}).waitFor({timeout:10000})
 hasBooking=true
 await page.goto(base+'/reserve/'+id+'?t=fixture2')
 await page.getByRole('heading',{name:'確定済みの面談'}).waitFor()
 assert.equal(await page.getByRole('heading',{name:'対面面談の日時を選ぶ'}).count(),0)
 await page.getByRole('button',{name:'日程変更'}).click()
 await page.getByRole('heading',{name:'対面面談の日時を選ぶ'}).waitFor()
 console.log('Existing booking: management displayed first, calendar opens via date change')
 rejected=true
 await page.goto(base+'/reserve/'+id+'?t=expired')
 await page.getByRole('link',{name:'LINEで予約リンクを再発行する'}).waitFor()
 assert.match(await page.getByRole('link',{name:'LINEで予約リンクを再発行する'}).getAttribute('href'),/^https:\/\/line.me\/R\/oaMessage\/%40qa/)
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true)
 console.log('Mobile UI: pending, completion, reissue and narrow viewport verified')
}finally{await browser.close();server.close()}
