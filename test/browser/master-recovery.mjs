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
import {poolFor,assertAppRole} from '../../dist/core.js'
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
const dir=await mkdtemp(join(tmpdir(),'npl-recovery-ui-'))
const pg=new EmbeddedPostgres({databaseDir:join(dir,'db'),user:'night_owner',password:'local-owner',
  port,persistent:true,authMethod:'scram-sha-256',initdbFlags:['--locale=C','--encoding=UTF8'],
  postgresFlags:['-h','127.0.0.1','-c','unix_socket_directories='],onLog:()=>{}})
const cfg={origin,master:randomBytes(32),external:false,automation:false}
const password='Initial local account password!'
let server,pool,owner
async function start(){
  server=createApp(pool,cfg).listen(webPort,'127.0.0.1')
  await new Promise(resolve=>server.once('listening',resolve))
}
async function post(path,data,cookie,status=200){
  const response=await fetch(origin+'/api/v1'+path,{method:'POST',headers:{Origin:origin,
    'Content-Type':'application/json','Idempotency-Key':randomUUID(),...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(data)})
  const result=await response.json()
  assert.equal(response.status,status,path+' '+result.code)
  return {result,cookie:response.headers.get('set-cookie')?.split(';')[0]}
}
async function supervisorPage(browser,credential,width){
  const page=await browser.newPage({viewport:{width,height:900}})
  page.setDefaultTimeout(6000)
  const [name,value]=credential.split('=')
  await page.context().addCookies([{name,value,url:origin,httpOnly:true,sameSite:'Strict'}])
  // Keep the real user's clipboard intact. Exercise both copy success and denial.
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,'clipboard',{value:{async writeText(text){
      if(window.denyCopy)throw new Error('clipboard disabled')
      window.copied=text
    }}})
  })
  await page.goto(origin+'/platform/')
  return page
}
const fit=async page=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
const shot=async(page,part)=>{
  if(process.env.RECOVERY_PREVIEW_DIR)await page.screenshot({path:join(process.env.RECOVERY_PREVIEW_DIR,part+'.png')})
}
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
  const shortcut={name:'パスワード再設定',exact:true}
  const action={name:/^パスワード再設定リンクを発行/}
  for(const [engine,width] of [[chromium,1366],[webkit,390]]){
    const address='master-'+width+'@example.test',slug='agency-'+width
    const {result:{tenant,invitation}}=await post('/platform/agencies',{legal_name:'エール（動作確認用）',
      slug,email:address,password_only:true,store_name:'検証店舗'},cookie,201)
    const executablePath=engine===chromium?process.env.NPL_CHROMIUM_EXEC:process.env.NPL_WEBKIT_EXEC
    const browser=await engine.launch({headless:true,executablePath})
    try{
      const page=await supervisorPage(browser,cookie,width)
      const choose=async()=>{
        await page.locator('#agency-select').selectOption(tenant.id)
        await page.getByRole('button',shortcut).click()
        await page.locator('#master-password-help').waitFor()
      }
      await choose()
      await page.getByRole('button',{name:'招待リンクを再発行'}).waitFor()
      assert.equal(await page.getByRole('button',action).count(),0)
      await post('/auth/activate',{invite:invitation.url.split('#')[1],password})
      await page.reload();await choose()
      const open=page.getByRole('button',action)
      assert.ok(await open.isEnabled())
      await fit(page)
      await page.evaluate(()=>scrollTo(0,0))
      await shot(page,'ready-'+width)
      await page.getByRole('button',shortcut).click()
      await shot(page,'members-'+width)
      const panel=page.locator('.recovery-confirm')
      const copy=panel.getByRole('button',{name:'再設定リンクをコピー'})
      const requests=[]
      page.on('request',r=>{if(r.url().endsWith('/password-reset'))requests.push(r.postDataJSON().action)})
      await open.click()
      assert.ok((await panel.innerText()).includes(address))
      assert.match(await panel.innerText(),/発行から24時間以内に1回だけ使えます/)
      await panel.getByText('キャンセル').click()
      assert.equal(requests.length,0)
      await open.click()
      await fit(page)
      await shot(page,'confirm-'+width)
      await panel.getByText('リンクを発行する',{exact:true}).click()
      await copy.waitFor()
      await fit(page)
      await shot(page,'copy-'+width)
      await copy.click()
      await page.getByText(/コピーしました/).waitFor()
      const initial=await page.evaluate(()=>window.copied)
      assert.ok(initial.startsWith(origin+'/master/recovery/#'))
      assert.equal((await page.content()).includes(initial),false)
      await panel.getByRole('button',{name:'閉じる',exact:true}).click()
      await page.reload();await choose()
      assert.equal(await copy.count(),0)
      await page.getByRole('button',{name:'リンクを無効にする',exact:true}).click()
      await panel.getByText('このリンクを無効にする').click()
      await page.getByText('リンクを無効にしました。').waitFor()
      await post('/auth/master/recovery/policy',{recovery:new URL(initial).hash.slice(1)},null,400)
      await open.click()
      await panel.getByText('リンクを発行する',{exact:true}).click()
      await copy.waitFor()
      await panel.getByRole('button',{name:'閉じる',exact:true}).click()
      await page.getByRole('button',{name:/^再設定リンクを再発行/}).click()
      await panel.getByText('新しいリンクを発行する').click()
      await copy.waitFor()
      await page.evaluate(()=>{window.denyCopy=true})
      await copy.click()
      const fallback=panel.getByLabel('手動コピー用の再設定リンク')
      await fallback.waitFor({state:'visible'})
      const url=await fallback.inputValue()
      assert.ok(url.startsWith(origin+'/master/recovery/#')&&url!==initial)
      await panel.getByRole('button',{name:'閉じる',exact:true}).click()
      assert.equal(await fallback.count(),0)
      assert.deepEqual(requests,['issue','revoke','issue','issue'])
      const recipient=await browser.newPage({viewport:{width,height:850}})
      recipient.setDefaultTimeout(6000)
      await recipient.goto(url)
      await recipient.locator('#recovery-form').waitFor()
      assert.equal(new URL(recipient.url()).hash,'')
      assert.ok(await recipient.locator('#recovery-factor').isHidden())
      const next='Local new passphrase for verification!'
      for(const field of ['password','confirmation'])await recipient.locator('input[name='+field+']').fill(next)
      await recipient.getByRole('button',{name:'パスワードを再設定'}).click()
      await recipient.getByText(/再設定が完了しました/).waitFor()
      await fit(recipient)
      await post('/auth/master/login',{tenant:slug,email:address,password:next})
      await recipient.reload()
      await recipient.getByText(/管理者から受け取った最新の再設定リンクを開いてください/).waitFor()
      await recipient.goto(origin+'/master/')
      await recipient.goto(url)
      await recipient.getByText(/このリンクは使えません/).waitFor()
      assert.ok(await recipient.locator('#recovery-form').isHidden())
      await page.reload();await choose()
      await page.getByText('発行・再設定履歴',{exact:false}).click()
      await page.locator('.recovery-history').getByText(/再設定完了/).waitFor()
      await page.locator('.recovery-history').getByText(/無効化/).waitFor()
      assert.equal(await page.locator('.recovery-history').getByText(/リンク発行/).count(),3)
      await fit(page);await shot(page,'history-'+width)
      console.log('PASS',engine.name(),width,'reset, login and history')
      const section=page.locator('#agency-directory-detail')
      const dialog=page.locator('dialog.store-confirm')
      const click=(name,scope=section)=>scope.getByRole('button',{name,exact:true}).click()
      await click('店舗を削除')
      await click('キャンセル',dialog)
      await click('店舗を削除')
      await dialog.getByLabel('削除する理由').fill('検証終了')
      await dialog.getByLabel(/確認のため店舗名/).fill('別店舗')
      assert.ok(await dialog.getByRole('button',{name:'削除を確定'}).isDisabled())
      await dialog.getByLabel(/確認のため店舗名/).fill('検証店舗')
      assert.ok(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth+1))
      await shot(page,'remove-'+width)
      await click('削除を確定',dialog)
      await section.locator('.store-feedback').filter({hasText:'削除しました'}).waitFor()
      await page.reload();await choose()
      await section.locator('.store-trash summary').click()
      await fit(page)
      await click('店舗を復元')
      await dialog.getByLabel('復元する理由').fill('テスト再開')
      await dialog.getByLabel(/確認のため店舗名/).fill('検証店舗')
      await click('復元を確定',dialog)
      await section.locator('.store-feedback').filter({hasText:'復元しました'}).waitFor()
      assert.equal(await section.locator('.store-trash').count(),0)
      await section.getByRole('button',{name:'店舗を削除'}).waitFor()
      await fit(page);await shot(page,'restored-'+width)
      console.log('PASS',engine.name(),width,'store archive, reload and restore')
    }finally{await browser.close()}
  }
}finally{
  if(server)await new Promise(resolve=>server.close(resolve))
  await Promise.allSettled([pool?.end(),owner?.end()])
  await pg.stop()
  await rm(dir,{recursive:true,force:true})
}
