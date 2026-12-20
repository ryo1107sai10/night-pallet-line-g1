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
const dir=await mkdtemp(join(tmpdir(),'npl-line-diag-'))
const pg=new EmbeddedPostgres({databaseDir:join(dir,'db'),user:'night_owner',password:'local-owner',
  port,persistent:true,authMethod:'scram-sha-256',initdbFlags:['--locale=C','--encoding=UTF8'],
  postgresFlags:['-h','127.0.0.1','-c','unix_socket_directories='],onLog:()=>{}})
const cfg={origin,master:randomBytes(32),external:true,automation:false}
const password='Initial local account password!'
let server,pool,owner
async function start(){
  server=createApp(pool,cfg,line,undefined,{wake:async task=>{if(task.source==='connection')tasks.push(task)}}).listen(webPort,'127.0.0.1')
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
import {dispatchLineWork} from '../../dist/line-dispatch.js'
import {runProbes} from './line-probe.mjs'
import {workOnce} from '../../dist/jobs.js'
import {createHmac} from 'node:crypto'
let pushes=0,endpoint='',enabled=true,identity=true,verifyCount=0
const tasks=[],outbox=[]
const bot={id:'1234567890',user:'U'+'1'.repeat(32),basic:'@fixture',usage:1}
const line=new LineAPI(async (url,init)=>{
  switch(new URL(url).pathname){
    case '/v2/oauth/verify':verifyCount++;return Response.json({client_id:identity?bot.id:'1234500000'})
    case '/v2/bot/channel/webhook/endpoint':return Response.json({endpoint,active:enabled})
    case '/v2/bot/channel/webhook/test':return Response.json({success:true})
    case '/v2/bot/info':return Response.json({userId:bot.user,basicId:bot.basic})
    case '/v2/bot/message/quota':return Response.json({type:'limited',value:200})
    case '/v2/bot/message/quota/consumption':return Response.json({totalUsage:bot.usage})
    case '/v2/bot/message/push':pushes++;outbox.push(JSON.parse(init.body));return Response.json({},{headers:{'x-line-request-id':'local-test'}})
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
    (SELECT jsonb_agg(b ORDER BY id) FROM interview_booking b WHERE store_id=$1) AS appointments,
    (SELECT jsonb_agg(d ORDER BY id) FROM service_delivery d WHERE store_id=$1) AS notices,
    (SELECT jsonb_agg(sl ORDER BY id) FROM interview_slot sl WHERE store_id=$1) AS slots FROM store WHERE id=$1`,[id])).rows[0])
  const before=await snapshot()
  assert.equal(before.appointments[0].status,'confirmed')
  assert.equal(before.notices[0].status,'queued')
  const path='/stores/'+id+'/connections/'+channel
  const api=async(path,actor=admin)=>{
    const r=await fetch(origin+'/api/v1'+path,{headers:{Cookie:actor}})
    if(!r.ok)throw new Error(path+' '+r.status)
    return r.json()
  }
  const incoming=async text=>{
    const body=JSON.stringify({destination:'U'+'1'.repeat(32),events:[{webhookEventId:randomUUID(),type:'message',timestamp:Date.now(),
      source:{type:'user',userId:'U'+'2'.repeat(32)},message:{id:randomUUID(),type:'text',text}}]})
    const response=await fetch(endpoint,{method:'POST',body,headers:{'Content-Type':'application/json',
      'X-Line-Signature':createHmac('sha256','a'.repeat(32)).update(body).digest('base64')}})
    assert.equal(response.status,200)
    await workOnce(pool,cfg,line)
  }
  const capture=async(locator,file)=>{
    if(process.env.DIAG_SHOTS)await locator.screenshot({path:join(process.env.DIAG_SHOTS,file+'.png')})
  }
  for(const [engine,width] of [[chromium,1280],[webkit,390]]){
    const browser=await engine.launch({executablePath:engine===chromium?process.env.NPL_CHROMIUM_EXEC:process.env.NPL_WEBKIT_EXEC})
    const page=await browser.newPage({viewport:{width,height:900},locale:'ja-JP'})
    const errors=[],sent=[]
    page.on('pageerror',e=>errors.push(e.message))
    page.on('request',r=>{if(r.url().endsWith('/send'))sent.push(r.method())})
    page.on('response',r=>{if(r.status()>=400)console.log('response',r.status(),new URL(r.url()).pathname)})
    await page.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort())
    const [name,value]=admin.split('=')
    await page.context().addCookies([{name,value,url:origin,httpOnly:true,sameSite:'Strict'}])
    await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{async writeText(text){window.copied=text}}}))
    page.setDefaultTimeout(8500)
    const form=page.locator('#line-console-checks'),root=page.locator('.line-diagnosis')
    const last=form.locator('[name=non_developer]'),stage=key=>root.locator('[data-stage="'+key+'"]').waitFor()
    const selectCheck=async key=>{
      const tile=root.locator('button[data-key="'+key+'"]')
      await tile.click()
      assert.equal(await tile.getAttribute('aria-expanded'),'true')
      assert.ok(await root.locator('.ld-next li').count()>0)
      assert.equal(await root.locator('.ld-next .ld-goal').count(),1)
    }
    const click=title=>root.getByRole('button',{name:title,exact:true}).click()
    try{
      await page.goto(origin+'/agency-line/?store='+id)
      await form.waitFor()
      assert.equal(await form.locator('[type=checkbox]').count(),4)
      assert.equal(await root.getByText('ピヨ丸に解決手順を聞く').count(),0)
      const fits=async()=>assert.ok(await root.evaluate(n=>n.scrollWidth<=n.clientWidth+1&&n.getBoundingClientRect().right<=innerWidth+1))
      await fits()
      if(engine===chromium){
        assert.ok(await last.isDisabled())
        assert.equal(await root.locator('.ld-locked').count(),1)
        const n=verifyCount
        const note=form.locator('[name=reason]')
        await note.fill('メモを保持')
        for(const key of ['token_verified','webhook_verified','tester_verified','receive_verified','send_accepted','delivery_confirmed']){
          await selectCheck(key)
          await fits()
        }
        await click('案内を閉じる')
        assert.ok(await root.locator('[data-key=delivery_confirmed]').evaluate(el=>el===document.activeElement))
        assert.equal(await note.inputValue(),'メモを保持')
        await note.clear()
        assert.equal(verifyCount,n)
        assert.equal(pushes,0)
        assert.equal(await form.locator('input:checked').count(),0)
        await capture(form,'before')
        for(const box of (await form.locator('[type=checkbox]').all()).slice(0,3))await box.check()
        await click('確認結果を保存')
        await stage('webhook_url')
        await selectCheck('webhook_verified')
        assert.match(await root.locator('.ld-next').innerText(),/Webhook URLが一致しません/)
        await capture(root.locator('.ld-next'),'repair')
        assert.ok(await last.isDisabled())
        assert.equal(await root.locator('.ld-next a').getAttribute('href'),'https://developers.line.biz/console/channel/1234567890/messaging-api')
        await click('専用URLをコピー')
        endpoint=await page.evaluate(()=>window.copied)
        assert.equal(endpoint,origin+'/api/v1/webhooks/line/'+channel)
        enabled=false
        const count=verifyCount
        await click('Webhookだけ再診断')
        await stage('webhook_off')
        assert.match(await root.locator('.ld-next').innerText(),/Webhookがオフ/)
        assert.equal(await root.locator('[aria-expanded=true]').count(),1)
        enabled=true
        await click('Webhookだけ再診断')
        await root.locator('[data-stage=test]').waitFor({state:'attached'})
        assert(await root.getByRole('button',{name:'接続テストを開始',exact:true}).isEnabled())
        assert.equal(await root.locator('[aria-expanded=true]').count(),0)
        assert.equal(await root.locator('button[data-key=webhook_verified]').count(),0)
        assert.equal(verifyCount,count)
        assert.ok(await last.isDisabled())
        const hist=await api(path+'/diagnostics')
        const early=await fetch(origin+'/api/v1'+path+'/console',{method:'PATCH',headers:{Origin:origin,Cookie:admin,'Content-Type':'application/json'},
          body:JSON.stringify({revision:hist.revision,ownership_verified:true,provider_verified:true,redelivery_enabled:true,
            auto_reply_checked:true,non_developer:true,delivery_confirmed:true,reason:'テスト受信前の保存は不可'})})
        assert.equal(early.status,409)
        assert.equal((await early.json()).code,'SEND_NOT_ACCEPTED')
        assert.deepEqual(await api(path+'/diagnostics'),hist)
        assert.deepEqual(hist.history.map(h=>h.issue),[null,'webhook_off','webhook_url',null])
        assert.doesNotMatch(JSON.stringify(hist),/test-channel-token|http|aaaaaa|@fixture/)
        assert.equal((await fetch(origin+'/api/v1/stores/'+other+'/connections/'+channel+'/diagnostics',{headers:{Cookie:admin}})).status,404)
        await root.locator('.ld-advanced summary').first().click()
        await click('テストコードを発行')
        await stage('verify')
        const first=await root.locator('pre').textContent()
        await form.locator('[name=reason]').fill('入力を保持')
        assert.equal(await form.locator('[name=reason]').inputValue(),'入力を保持')
        await incoming(first)
        await stage('receive')
        await incoming('動作確認')
        await stage('ready')
        assert.equal(sent.length,0)
        assert.equal(pushes,0)
        await click('接続テストを1通送る')
        await stage('sending')
        await selectCheck('send_accepted')
        assert.match(await root.locator('.ld-next').innerText(),/もう一度送らず/)
        assert.equal(await last.isDisabled(),true)
        await workOnce(pool,cfg,line)
        await stage('accepted')
        await root.locator('[name=non_developer]:enabled').waitFor()
        assert.deepEqual(sent,['POST'])
        assert.equal(pushes,1)
        assert.equal(await form.locator('[name=reason]').inputValue(),'入力を保持')
        assert.ok(await last.isEnabled()&&!await last.isChecked())
        await selectCheck('delivery_confirmed')
        await click('受信の確認欄へ')
        assert.ok(await last.evaluate(el=>el===document.activeElement&&!el.checked))
        assert.equal(pushes,1)
        await capture(form,'accepted')
        await last.check()
        await click('確認結果を保存')
        await stage('complete')
        assert.equal((await api('/stores/'+id+'/connections'))[0].status,'connected')
      }
      await stage('complete')
      assert.equal(await root.locator('.ld-board .ld-good').count(),6)
      assert.ok(await last.isChecked())
      const snapshotChannel=()=>dbCall(async db=>(await db.query('SELECT * FROM channel WHERE id=$1',[channel])).rows[0])
      const channelBefore=await snapshotChannel()
      identity=false
      await click('トークンだけ再診断')
      await stage('wrong_channel')
      await fits()
      await capture(root,'inspection-'+width)
      assert.deepEqual(await snapshotChannel(),channelBefore)
      identity=true
      await click('トークンだけ再診断')
      await stage('complete')
      assert.deepEqual(await snapshotChannel(),channelBefore)
      assert.deepEqual(await snapshot(),before)
      assert.equal(pushes,1)
      if(engine===webkit){
        const [name,value]=cookie.split('=')
        await page.context().addCookies([{name,value,url:origin,httpOnly:true,sameSite:'Strict'}])
        const {result}=await post('/platform/tenants/'+tenant.id+'/enter',{},cookie)
        await page.goto(origin+result.url+'?store='+id+'#line-connection')
        await root.waitFor()
        await page.locator('#piyo-launcher').waitFor()
        await click('ピヨ丸に解決手順を聞く')
        await page.getByRole('button',{name:'実機テストの画面ツアー'}).waitFor()
        await page.getByText('端末への到着を記録済みです',{exact:true}).last().waitFor()
        await page.getByRole('button',{name:'接続診断の画面に戻る'}).click()
        assert.deepEqual(await snapshotChannel(),channelBefore)
      }
      assert.deepEqual(errors,[])
      console.log(engine.name(),width,'PASS, bookings, delivery and connected state preserved')
    }catch(error){
      console.log(errors,await root.innerText({timeout:1000}).catch(()=>page.locator('body').innerText().then(v=>v.slice(0,250))))
      throw error
    }finally{await browser.close()}
  }
  const oldState=await dbCall(async db=>(await db.query('SELECT * FROM channel WHERE id=$1',[channel])).rows[0])
  await runProbes({shop,api,post,admin,bot,origin,setEndpoint:v=>endpoint=v,tasks,outbox,run:task=>dispatchLineWork(pool,cfg,line,task),
    legacyEndpoint:endpoint,capture,dbFor:(store,task)=>tx(owner,async db=>{await scope(db,tenant.id,store);return task(db)})})
  assert.deepEqual(await snapshot(),before)
  assert.deepEqual(await dbCall(async db=>(await db.query('SELECT * FROM channel WHERE id=$1',[channel])).rows[0]),oldState)
}finally{
  if(server)await new Promise(resolve=>server.close(resolve))
  await Promise.allSettled([pool?.end(),owner?.end()])
  await pg.stop()
  await rm(dir,{recursive:true,force:true})
}
