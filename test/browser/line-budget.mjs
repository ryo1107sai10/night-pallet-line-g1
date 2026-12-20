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
  await dbCall(async db=>{
    await db.query("UPDATE channel SET checks=checks||'{\"token_verified\":true}' WHERE id=$1",[channel])
    await db.query("UPDATE store SET auto_enabled=true,auto_enabled_at=now(),contract_active=true WHERE id=$1",[id])
  })
  const before=async()=>dbCall(async db=>(await db.query('SELECT delivery_version,auto_enabled,auto_enabled_at,contract_active FROM store WHERE id=$1',[id])).rows[0])
  const snapshot=await before()
  const path='/api/v1/stores/'+id+'/line-budget'
  const query=async (path,body,cookie=admin)=>fetch(origin+path,{method:body?'PATCH':'GET',headers:{Origin:origin,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},body:body&&JSON.stringify(body)})
  assert.equal((await query(path,null,null)).status,401)
  assert.equal((await query('/api/v1/stores/'+randomUUID()+'/line-budget')).status,404)
  const fresh=await (await query(path)).json()
  assert.equal(fresh.monthly_limit,null)
  assert.equal(fresh.channels[0].ordinary,20)
  assert.ok(!JSON.stringify(fresh).includes('test-channel-token'))
  const change={revision:fresh.revision,reason:'検証',monthly_limit:100,notification_reserve_percent:0}
  for(const invalid of [{monthly_limit:0},{notification_reserve_percent:101},{notification_reserve_percent:-1},{enabled:false},{reason:''}]){
    assert.equal((await query(path,{...change,...invalid})).status,400)
  }
  await dbCall(async db=>{
    const location=await locationOf(db,id)
    const budget=kind=>messageBudget(db,location,null,undefined,undefined,{channel,quota:{limit:200,used:180},kind})
    assert.match(await budget('intake_prompt'),/面接通知用/)
    assert.equal(await budget('interview_confirm'),null)
    assert.equal(await budget('interview_reminder'),null)
  })
  for(const [engine,width] of [[chromium,1366],[webkit,390]]){
    used=160
    const executablePath=engine===chromium?process.env.NPL_CHROMIUM_EXEC:process.env.NPL_WEBKIT_EXEC
    const browser=await engine.launch({headless:true,executablePath})
    try{
      const page=await browser.newPage({viewport:{width,height:900}})
      page.setDefaultTimeout(6000)
      const [name,value]=admin.split('=')
      await page.context().addCookies([{name,value,url:origin,httpOnly:true,sameSite:'Strict'}])
      page.on('dialog',d=>d.accept())
      const errors=[]
      page.on('pageerror',e=>errors.push(e.message))
      await page.goto(origin+'/master/?store='+id)
      const root=page.locator('#agency-budget')
      const shown=text=>root.getByText(text).waitFor()
      await shown('上限の80％に到達')
      await shown('通常配信　残り 20通')
      used=180
      await root.getByText('残数を更新').click()
      await shown('上限の90％に到達')
      await shown('通常配信　残り 0通')
      await page.getByRole('button',{name:'詳細モード',exact:true}).click()
      await root.getByText('送信上限を設定').click()
      const mode=root.getByLabel('上限の設定方法')
      await mode.selectOption('manual')
      await root.getByLabel('店舗全体の月間上限（通）').fill('100')
      await root.getByLabel('面接通知用に確保（％）').fill('0')
      await root.getByLabel('変更理由').fill('検証用の店舗上限')
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
      if(process.env.BUDGET_PREVIEW_DIR)await root.screenshot({path:join(process.env.BUDGET_PREVIEW_DIR,'settings-'+width+'.png')})
      await root.getByText('送信枠を保存').click()
      await shown(/送信枠を保存しました。店舗上限 100通/)
      await shown('通常配信　残り 20通')
      assert.equal((await query(path,change)).status,409)
      await page.locator('#agency-store').selectOption(other)
      await shown('公式LINEを連携すると今月の残数を確認できます。')
      assert.equal(await root.getByText('上限の90％に到達').count(),0)
      await page.locator('#agency-store').selectOption(id)
      await shown(/店舗上限 100通/)
      await root.getByText('送信上限を設定').click()
      await mode.selectOption('auto')
      await root.getByLabel('変更理由').fill('自動に復帰')
      await root.getByText('送信枠を保存').click()
      await shown(/送信枠を保存しました。LINE連動/)
      await shown('面接通知専用 20通')
      unavailable=true
      await root.getByText('残数を更新').click()
      await shown(/LINEの通数を取得できません/)
      assert.equal(await root.getByText('面接通知専用 20通').count(),0)
      unavailable=false
      assert.deepEqual(errors,[])
      assert.deepEqual(await before(),snapshot)
      assert.equal(pushes,0)
      console.log('PASS',engine.name(),width,'automatic, manual, warnings, reserve, isolation, unchanged dispatch, 0 pushes')
    }finally{await browser.close()}
  }
}finally{
  if(server)await new Promise(resolve=>server.close(resolve))
  await Promise.allSettled([pool?.end(),owner?.end()])
  await pg.stop()
  await rm(dir,{recursive:true,force:true})
}
