import {tryPractice} from './practice.mjs'
// Standalone local application, disposable DB, synthetic masters and an isolated clipboard.
import assert from 'node:assert/strict'
import {randomBytes,randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Secret,TOTP} from 'otpauth'
import EmbeddedPostgres from 'embedded-postgres'
import {chromium,webkit} from 'playwright'
import {previousCode} from '../helpers/totp.mjs'
import {poolFor,assertAppRole,scope,tx} from '../../dist/core.js'
import {bootstrap,inviteSupervisor,migrate} from '../../dist/setup.js'
import {createApp} from '../../dist/app.js'

async function freeport(){
  const probe=createServer().listen(0,'127.0.0.1')
  await new Promise(resolve=>probe.once('listening',resolve))
  const port=probe.address().port
  await new Promise(resolve=>probe.close(resolve))
  return port
}
const port=await freeport(),webPort=await freeport(),origin='http://127.0.0.1:'+webPort
const dir=await mkdtemp(join(tmpdir(),'npl-budget-ui-'))
const pg=new EmbeddedPostgres({databaseDir:join(dir,'db'),user:'night_owner',password:'local-owner',
  port,persistent:true,authMethod:'scram-sha-256',initdbFlags:['--locale=C','--encoding=UTF8'],
  postgresFlags:['-h','127.0.0.1','-c','unix_socket_directories='],onLog:()=>{}})
const cfg={origin,master:randomBytes(32),external:true,automation:false}
const password='Initial local account password!'
let server,pool,owner
async function start(){
  server=createApp(pool,cfg,line).listen(webPort,'127.0.0.1')
  await new Promise(resolve=>server.once('listening',resolve))
}
async function post(path,data,cookie,status=200){
  const response=await fetch(origin+'/api/v1'+path,{method:'POST',headers:{Origin:origin,
    'Content-Type':'application/json','Idempotency-Key':randomUUID(),...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(data)})
  const result=await response.json()
  assert.equal(response.status,status,path+' '+result.code)
  return {result,cookie:response.headers.get('set-cookie')?.split(';')[0]}
}

import {LineAPI} from '../../dist/line.js'
import {locationOf} from '../../dist/automation.js'
import {messageBudget} from '../../dist/delivery-budget.js'
let used=160,unavailable=false,pushes=0
const line=new LineAPI(async url=>{
  switch(new URL(url).pathname){
    case '/v2/oauth/verify':return Response.json({client_id:'1234567890'})
    case '/v2/bot/info':return Response.json({userId:'U'+'1'.repeat(32),basicId:'@fixture'})
    case '/v2/bot/message/quota':return Response.json(unavailable?{}:{type:'limited',value:200})
    case '/v2/bot/message/quota/consumption':return Response.json({totalUsage:used})
    case '/v2/bot/message/push':pushes++;break
  }
  throw new Error('Unexpected LINE call')
})
try{
  await pg.initialise();await pg.start()
  owner=poolFor('postgresql://night_owner:local-owner@127.0.0.1:'+port+'/postgres')
  await owner.query("CREATE ROLE night_app LOGIN NOBYPASSRLS PASSWORD 'app-test'")
  pool=poolFor('postgresql://night_app:app-test@127.0.0.1:'+port+'/postgres')
  await migrate(owner,'night_app');await assertAppRole(pool)
  await start()
  await bootstrap(owner,cfg,{slug:'original',name:'旧代理店',email:'original@example.test'})
  const email='supervisor@example.test'
  const supervisor=await inviteSupervisor(owner,cfg,{slug:'supervisor',name:'管理会社',displayName:'監督者',email,agency:'original'})
  await post('/auth/activate',{invite:supervisor.invite_code,password,code:await previousCode(supervisor.setup_key)})
  const code=new TOTP({secret:Secret.fromBase32(supervisor.setup_key)}).generate()
  const {cookie}=await post('/auth/platform/login',{tenant:'supervisor',email,password,code})
  const address='operations@example.test',slug='budget-demo'
  const {result:{tenant,invitation}}=await post('/platform/agencies',{legal_name:'エール（検証用）',slug,email:address,password_only:true},cookie,201)
  await post('/auth/activate',{invite:invitation.url.split('#')[1],password})
  const {cookie:admin}=await post('/auth/master/login',{tenant:slug,email:address,password})
  async function shop(name){
    const {result}=await post('/stores',{name,address:'東京都',business_type:'飲食店',responsible:'テスト',timezone:'Asia/Tokyo',cutoff:'06:00'},admin,201)
    return result.id
  }
  const id=await shop('サンプル店'),other=await shop('別店舗')
  const {result:{id:channel}}=await post('/stores/'+id+'/connections',{owner_name:'検証法人',provider_id:'provider',account_type:'unverified',management_authority:'検証用',channel_secret:'a'.repeat(32),token_type:'console',label:'採用公式LINE',purpose:'recruitment',messaging_id:'1234567890',access_token:'test-channel-token'},admin,201)
  const dbCall=work=>tx(owner,async db=>{await scope(db,tenant.id,id);return work(db)})
  const old=process.env.MEASURE_BEFORE==='1'
  // A confirmed booking and its queued reminder must survive every administrative edit.
  await dbCall(async db=>{
    const slot=randomUUID(),booking=randomUUID(),subject=randomUUID()
    await db.query(`INSERT INTO interview_slot(id,tenant_id,store_id,channel_id,starts_at,ends_at,method,instructions,published)
      VALUES($1,$2,$3,$4,now()+interval '4 days',now()+interval '4 days 30 minutes','onsite','検証室',true)`,[slot,tenant.id,id,channel])
    await db.query(`INSERT INTO interview_booking(id,tenant_id,store_id,channel_id,applicant_key,slot_id,applicant_name,status)
      VALUES($1,$2,$3,$4,$5,$6,'架空応募者','confirmed')`,[booking,tenant.id,id,channel,subject,slot])
    await db.query(`INSERT INTO service_delivery(id,tenant_id,store_id,channel_id,purpose,subject,kind,object_id,object_revision,generation,scope_version,next_at,expires_at)
      SELECT $1,tenant_id,store_id,id,'recruitment',$2,'interview_reminder',$3,1,generation,'mock',now()+interval '3 days',now()+interval '4 days'
      FROM channel WHERE id=$4`,[randomUUID(),subject,booking,channel])
  })
  const snapshot=()=>dbCall(async db=>(await db.query(`SELECT auto_enabled,contract_active,delivery_version,
    (SELECT jsonb_agg(g ORDER BY booking_id) FROM interview_google_sync g WHERE store_id=$1) AS calendar,
    (SELECT count(*) FROM applicant_send WHERE store_id=$1) AS outgoing,
    (SELECT count(*) FROM recruitment_intake_run WHERE store_id=$1) AS intakes,
    (SELECT count(*) FROM applicant_tag_assignment WHERE store_id=$1) AS tags,
    (SELECT count(*) FROM interview_line_request WHERE store_id=$1) AS requests,
    (SELECT jsonb_agg(b ORDER BY id) FROM interview_booking b WHERE store_id=$1) AS appointments,
    (SELECT jsonb_agg(d ORDER BY id) FROM service_delivery d WHERE store_id=$1) AS notices,
    (SELECT jsonb_agg(sl ORDER BY id) FROM interview_slot sl WHERE store_id=$1) AS slots FROM store WHERE id=$1`,[id])).rows[0])
  const before=await snapshot()
  assert.equal(before.appointments[0].status,'confirmed')
  assert.equal(before.notices[0].status,'queued')
  for(const [engine,width] of [[chromium,1366],[webkit,390]]){
    await dbCall(async db=>{
      await db.query("UPDATE channel SET checks=checks||'{\"token_verified\":true}' WHERE id=$1",[channel])
      await db.query('UPDATE store SET notification_reserve_percent=10 WHERE id=$1',[id])
    })
    const browser=await engine.launch({executablePath:engine===chromium?process.env.NPL_CHROMIUM_EXEC:process.env.NPL_WEBKIT_EXEC})
    const page=await browser.newPage({viewport:{width,height:850},locale:'ja-JP'})
    const [name,value]=admin.split('=')
    await page.context().addCookies([{name,value,url:origin,httpOnly:true,sameSite:'Strict'}])
    page.setDefaultTimeout(4800)
    const errors=[],steps={},requests=[]
    let label=''
    const hit=async locator=>{if(label)steps[label]++;await locator.click()}
    const phase=key=>{label=key;steps[key]=0}
    const done=()=>{console.log(width,label,steps[label]);label=''}
    const btn=(txt,el=page)=>el.getByRole('button',{name:txt,exact:true})
    const modal=page.locator('#dialog[open]')
    page.on('dialog',async d=>{if(label)steps[label]++;await d.accept()})
    page.on('pageerror',e=>errors.push(e.message))
    page.on('response',r=>{if(r.status()>=400)console.log(r.status(),new URL(r.url()).pathname)})
    await page.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort())
    try{
      await page.goto(origin+'/studio/?store='+id)
      await page.locator('#guide .guide-line').first().waitFor()
      if(!old){await tryPractice(page,width);assert.deepEqual(await snapshot(),before);assert.equal(pushes,0)}
      if(width<700&&!await page.locator('#guide').isVisible()){await page.locator('#library .library-list,#library .library-head,#library button').first().waitFor({state:'attached'});const close=page.locator('.sheet-close:visible').first();if(await close.count())await close.click()}
      await page.locator('#new').click()
      await modal.getByRole('button',{name:/面談予約後の案内を送りたい/}).click()
      await btn('次へ',modal).click()
      await modal.getByLabel('最初に送るメッセージ').fill('ご予約ありがとうございます。受付でお声がけください。')
      await btn('内容を確認',modal).click()
      await btn('この内容で下書きを作成',modal).click()
      if(width<700&&!await page.locator('#guide').isVisible()){await page.locator('#library .library-list,#library .library-head,#library button').first().waitFor({state:'attached'});const close=page.locator('.sheet-close:visible').first();if(await close.count())await close.click()}
      await btn('テストへ進む',page.locator('#journey')).click()
      phase('scenario')
      await hit(btn('シミュレーションを実行',modal))
      if(old){
        await hit(btn('テスト完了・公開確認へ',modal))
        await hit(btn('確認して承認する',modal))
        await hit(modal.getByLabel('店舗・LINE・対象条件・配信内容を確認しました'))
      }else await hit(btn('公開内容を確認する',modal))
      await modal.getByRole('button',{name:/^(この下書きを公開する|公開版を保存（配信準備要確認）)$/}).waitFor()
      const reason=modal.getByLabel(/別々に送る理由/)
      if(await reason.count())await reason.fill('別途受付手順を説明するため')
      await hit(modal.getByRole('button',{name:/^(この下書きを公開する|公開版を保存（配信準備要確認）)$/}))
      await modal.getByText('公開完了',{exact:true}).first().waitFor()
      done()
      await page.goto(origin+'/studio/?store='+id)
      await page.locator('#guide .guide-line').first().waitFor()
      // Let Studio finish loading the selected store before opening the intake editor.
      await page.waitForFunction(store=>document.querySelector('#settings-link')?.href.includes('store='+store),id)
      await page.locator('#library .library-list,#library .library-head,#library button').first().waitFor({state:'attached'})
      let intakeRecord,storedText
      await page.route('**/recruitment-intake/**',async r=>{
        const req=r.request()
        if(req.url().endsWith('/action')){
          requests.push(req.postDataJSON().action)
          return r.fulfill({json:{...intakeRecord,revision:intakeRecord.revision+1,active:true,live_revision:intakeRecord.revision}})
        }
        const res=await r.fetch()
        intakeRecord={...await res.json(),readiness:[],revision:1,active:false}
        return r.fulfill({json:intakeRecord})
      })
      if(width<700&&!await page.locator('#guide').isVisible()){await page.locator('#library .library-list,#library .library-head,#library button').first().waitFor({state:'attached'});const close=page.locator('.sheet-close:visible').first();if(await close.count())await close.click()}
      await page.locator('#interview-intake').click()
      await btn('この型を公開する',modal).waitFor()
      const guided=btn('模擬テストで確認する',modal)
      if(await guided.count())await guided.click()
      if(await reason.count())await reason.fill('追加の案内を区別するため')
      phase('intake')
      if(old)await hit(modal.getByLabel('プレビューで質問・予約・通知の順序を確認した'))
      await hit(btn('この型を公開する',modal))
      await btn('変更を公開する',modal).waitFor()
      if(!old)assert.ok(await btn('変更を公開する',modal).isDisabled())
      assert.deepEqual(requests,['publish'])
      done()
      phase('reset')
      await hit(btn('標準文面に戻す',modal))
      done()
      if(!old)await btn('元に戻す',modal).click()
      if(!old){
        const field=modal.locator('.intake-fields textarea').first()
        const custom='こんにちは、受付の確認用です。'
        await field.fill(custom)
        await btn('標準文面に戻す',modal).click()
        assert.notEqual(await field.inputValue(),custom)
        await btn('元に戻す',modal).click()
        assert.equal(await field.inputValue(),custom)
        await page.route('**/recruitment-intake',r=>{
          if(r.request().method()!=='PUT')return r.fallback()
          const saved=r.request().postDataJSON()
          storedText=saved.settings.greeting
          return r.fulfill({json:{...intakeRecord,revision:saved.revision+1,draft:saved.settings,active:true}})
        })
        await btn('閉じる',modal).last().click()
        await modal.waitFor({state:'hidden'})
        assert.equal(storedText,custom)
        assert.deepEqual(requests,['publish'])
      }
      await page.goto(origin+'/master/?store='+id)
      const root=page.locator('#agency-budget')
      await root.getByText('送信上限を設定').click()
      phase('refresh')
      await hit(btn('残数を更新',root))
      await root.locator('details:not([open])').waitFor({state:'attached'})
      done()
      await root.getByText('送信上限を設定').click()
      await root.getByLabel('面接通知用に確保（％）').fill('12')
      if(old)await root.getByLabel('変更理由').fill('検証')
      phase('budget')
      await hit(btn('送信枠を保存',root))
      await root.getByText(/送信枠を保存しました/).waitFor()
      done()
      await page.route('**/blank-test',r=>r.fulfill({contentType:'text/html',body:'<!DOCTYPE html><body></body>'}))
      await page.goto(origin+'/blank-test')
      await page.evaluate(async()=>{
        const {mountStoreHealth}=await import('/static/store-health.mjs')
        const root=document.createElement('section');document.body.replaceChildren(root)
        const row={id:'s',company:'検証',name:'検証店',checks:[],progress:{done:4,total:5},channels:[],acceptance_ready:true,ready:false,proof:{application:true,booking:true,overlap:true}}
        mountStoreHealth(root,{load:async()=>[row],accept:async(_,input)=>{window.accepted=true;return row},open(){},probe:async()=>row})
      })
      await btn('詳細・導入チェックを開く').click()
      phase('acceptance')
      const checks=page.locator('.health-confirm input[type=checkbox]')
      await checks.first().waitFor()
      for(const c of await checks.all())await hit(c)
      await hit(btn('実機確認を記録する'))
      await page.waitForFunction(()=>window.accepted)
      done()
      if(!old){
        const prompts=[]
        const collect=d=>prompts.push(d.message())
        page.on('dialog',collect)
        await page.evaluate(async()=>{
          const {bookingEditor}=await import('/interview/change-history.mjs')
          window.changes=[]
          const source={id:'old',channel_id:'fixture',booking_revision:3,reception_date:'2099-05-01'}
          const target={...source,id:'new',published:true,in_hours:true,starts_at:'2099-05-01T10:00:00Z',ends_at:'2099-05-01T10:30:00Z'}
          document.body.replaceChildren(bookingEditor(source,{
            store:{timezone:'Asia/Tokyo'},today:'2099-05-01',active:()=>true,report:e=>{throw Error(e)},
            load:async()=>({slots:[target]}),save:async change=>window.changes.push(change)
          }))
        })
        const editor=page.locator('.history-edit')
        await editor.locator('summary').click()
        await editor.locator('[name=slot]').selectOption('new')
        await btn('日程変更を確定',editor).click()
        await editor.locator('[name=reason_choice]').selectOption('応募者の希望')
        await btn('日程変更を確定',editor).click()
        assert.deepEqual(await page.evaluate(()=>window.changes),[])
        assert.equal(prompts.length,0)
        await editor.locator('[name=applicant_notified]').check()
        await btn('日程変更を確定',editor).click()
        await editor.locator('[name=action]').selectOption('cancel')
        await editor.locator('[name=reason_choice]').selectOption('その他')
        await btn('予約取消を確定',editor).click()
        assert.equal(prompts.length,1)
        await editor.locator('textarea').fill('日程の再調整')
        await btn('予約取消を確定',editor).click()
        await page.waitForFunction(()=>window.changes.length===2)
        assert.deepEqual(await page.evaluate(()=>window.changes),[
          {action:'reschedule',revision:3,slot:'new',reason:'応募者の希望',applicant_notified:true},
          {action:'cancel',revision:3,reason:'日程の再調整',applicant_notified:true}
        ])
        assert.equal(prompts.length,2)
        page.off('dialog',collect)
        console.log(width,'reschedule/cancel: reason, acknowledgement and confirmation retained')
      }
      let flags={},recorded=0
      const conn=origin+'/api/v1/stores/'+id+'/connections'
      await page.route(conn+'**',async r=>{
        const url=r.request().url()
        if(url===conn)return r.fulfill({json:[{id:channel,label:'検証LINE',basic_id:'@fixture',purpose:'recruitment',checks:flags,revision:recorded+1,webhook_url:origin+'/sample'}]})
        if(url.endsWith('/diagnostics'))return r.fulfill({json:{history:[]}})
        if(url.endsWith('/tests'))return r.fulfill({json:[]})
        if(url.endsWith('/console')){
          flags={...flags,...r.request().postDataJSON()};recorded++
          return r.fulfill({json:{checks:flags,revision:recorded+1}})
        }
        if(url.includes('/check-')){
          flags[url.endsWith('token')?'token_verified':'webhook_verified']=true
          return r.fulfill({json:{checks:flags,revision:recorded+1}})
        }
        return r.abort()
      })
      // Rendering schedules a separate history fetch. Saving or reloading
      // before it finishes can cancel the request in WebKit.
      const afterHistory=async navigate=>{
        if(old)return navigate()
        const [response]=await Promise.all([
          page.waitForResponse(r=>r.url()===conn+'/'+channel+'/diagnostics'),
          navigate()
        ])
        assert.equal(response.status(),200)
        await response.finished()
      }
      await afterHistory(()=>page.goto(origin+'/agency-line/?store='+id))
      const step=page.locator('#line-console-checks')
      await step.waitFor()
      phase('line')
      if(old){
        await hit(btn('確認する').first())
        await page.getByText(/アクセストークンとボットの照合：確認済|トークンとボットの照合：確認済/).waitFor()
        await hit(btn('確認する').last())
        await page.getByText(/Webhookの疎通：確認済/).waitFor()
      }
      for(const c of (await step.locator('[type=checkbox]').all()).slice(0,old?4:3))await hit(c)
      if(old)await step.locator('[name=reason]').fill('担当者')
      await afterHistory(()=>hit(step.locator('button[type=submit]')))
      await page.waitForFunction(()=>!document.querySelector('#line-console-checks button[type=submit]')?.disabled&&document.querySelector('#line-status').textContent.includes('保存'))
      assert.ok(flags.ownership_verified&&flags.provider_verified&&flags.redelivery_enabled&&flags.auto_reply_checked&&!flags.delivery_confirmed&&flags.token_verified&&flags.webhook_verified)
      flags={...flags,send_accepted:true,receive_verified:true,tester_verified:true}
      await afterHistory(()=>page.reload())
      await step.waitFor()
      for(const c of await step.locator('[type=checkbox]').all())if(!await c.isChecked()&&await c.isEnabled())await hit(c)
      if(old)await step.locator('[name=reason]').fill('テスター')
      await afterHistory(()=>hit(step.locator('button[type=submit]')))
      await page.waitForFunction(()=>document.querySelector('#line-status').textContent.includes('保存'))
      assert.equal(recorded,2)
      assert.ok(flags.non_developer&&flags.delivery_confirmed)
      done()
      assert.deepEqual(errors,[])
      assert.equal(pushes,0)
      assert.deepEqual(await snapshot(),before)
      console.log(width,'existing slot, confirmed booking and queued reminder unchanged, zero LINE pushes')
      assert.deepEqual(steps,old?{scenario:5,intake:3,reset:2,refresh:2,budget:2,acceptance:6,line:10}:{scenario:3,intake:1,reset:1,refresh:1,budget:1,acceptance:3,line:6})
      console.log('RESULT',width,JSON.stringify(steps))
    }catch(e){console.log(await page.locator('.dialog-alert').allTextContents(),errors);console.log((await page.locator('body').innerText()).slice(-470));throw e}
    finally{await browser.close()}
  }
}finally{
  if(server)await new Promise(resolve=>server.close(resolve))
  await Promise.allSettled([pool?.end(),owner?.end()])
  await pg.stop()
  await rm(dir,{recursive:true,force:true})
}
