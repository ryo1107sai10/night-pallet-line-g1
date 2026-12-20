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
const dir=await mkdtemp(join(tmpdir(),'npl-factor-ui-'))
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
  // Keep the real user's clipboard intact.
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
  const get=async(path,session=cookie,status=200)=>{
    const r=await fetch(origin+'/api/v1'+path,{headers:{Cookie:session}})
    assert.equal(r.status,status,path)
    return r.json()
  }
  const make=async slug=>{
    const address=slug+'@example.test'
    const {result:{tenant,invitation}}=await post('/platform/agencies',{legal_name:slug+'（テスト）',slug,email:address,password_only:true},cookie,201)
    await post('/auth/activate',{invite:invitation.url.split('#')[1],password})
    const login={tenant:slug,email:address,password}
    const {cookie:session}=await post('/auth/master/login',login)
    return {id:tenant.id,path:'/platform/agencies/'+tenant.id+'/authentication',login,session}
  }
  const frozen=await make('yeeell'),agency=await make('sandbox')
  const state=()=>get(agency.path)
  const policy=await state(),target=policy.masters[0].id
  const snap=()=>tx(owner,async db=>{
    await scope(db,frozen.id,undefined,true)
    const result=[];for(const table of ['tenant','tenant_master','staff','staff_session','master_password_reset','master_factor_setup','audit'])result.push(
      (await db.query('SELECT * FROM '+table+' WHERE '+(table==='tenant'?'id':'tenant_id')+'=$1 ORDER BY 1',[frozen.id])).rows);return result
  })
  const before=await snap()
  const generate=key=>new TOTP({secret:Secret.fromBase32(key)}).generate()
  // Isolated test clock: simulate a new supervisor interval between policy changes.
  const fresh=async()=>{
    await tx(owner,async db=>{
      await scope(db,cookie.split('=')[1].split('.')[0],undefined,true)
      await db.query('UPDATE staff SET last_totp_step=-1 WHERE email=$1',[email])
    })
    return generate(supervisor.setup_key)
  }
  const mutate=async(action,extra={},status=200)=>post(agency.path,{action,version:(await state()).version,...extra},cookie,status)
  const enter=(link,status=200,pw=password)=>post('/auth/master/authenticator',{action:'start',password:pw,link},null,status)
  const confirm=(link,challenge,code,status=200)=>post('/auth/master/authenticator',{action:'confirm',link,challenge,code},null,status)
  await get(agency.path,agency.session,401)
  await get('/platform/agencies/'+randomUUID()+'/authentication',cookie,404)
  await post(agency.path,{action:'issue',version:policy.version,target},agency.session,401)
  await mutate('issue',{target:(await get(frozen.path)).masters[0].id},404)
  const issue=async()=> (await mutate('issue',{target})).result.link.split('#')[1]
  const expired=await issue()
  await tx(owner,async db=>{await scope(db,agency.id,undefined,true);await db.query("UPDATE master_factor_setup SET expires_at=now()-interval '1 minute' WHERE staff_id=$1",[target])})
  await enter(expired,400)
  const revoked=await issue()
  await mutate('revoke',{target})
  await enter(revoked,400)
  const old=await issue(),link=await issue()
  await enter(old,400);await enter(link,400,'incorrect')
  await mutate('enable',{code:await fresh()},409)
  const {result:first}=await enter(link)
  assert.match(first.qr,/^data:image\/png/)
  const repeated=await state()
  assert.ok(!JSON.stringify(repeated).includes(first.setup_key))
  await confirm(link,first.challenge,await previousCode(first.setup_key))
  await enter(link,400)
  await post('/auth/master/login',agency.login)
  await mutate('enable',{},400)
  await mutate('enable',{code:await fresh()})
  await post('/auth/master/login',agency.login,null,400)
  const {cookie:active}=await post('/auth/master/login',{...agency.login,code:generate(first.setup_key)})
  await mutate('issue',{target},400)
  const replacement=(await mutate('issue',{target,code:await fresh()})).result.link.split('#')[1]
  const {result:second}=await enter(replacement)
  assert.notEqual(first.setup_key,second.setup_key)
  await confirm(replacement,second.challenge,await previousCode(second.setup_key))
  await enter(replacement,400)
  await post('/auth/master/login',{...agency.login,code:generate(second.setup_key)})
  await tx(owner,async db=>{
    await scope(db,agency.id,undefined,true)
    assert.equal((await db.query('SELECT count(*)::int AS n FROM staff_session WHERE staff_id=$1',[target])).rows[0].n,1)
  })
  await mutate('disable',{},400)
  await mutate('disable',{code:await fresh()})
  await post('/auth/master/login',agency.login)
  const events=(await state()).history.map(e=>e.operation)
  for(const op of ['issue','ready','enable','replace_link','replaced','disable','revoke'])assert.ok(events.includes('agency.factor.'+op))
  assert.deepEqual(await snap(),before)
  console.log('PASS scoped issuance, expiry, revocation, replay, password, registration, switch, rotation, history, unchanged agency')
  for(const [engine,width] of [[chromium,1366],[webkit,390]]){
    const browser=await engine.launch({executablePath:engine===chromium?process.env.NPL_CHROMIUM_EXEC:process.env.NPL_WEBKIT_EXEC})
    const b=(p,name)=>p.getByRole('button',{name,exact:true})
    const demo=await make('test'+width)
    try{
      const {cookie:browserCookie}=await post('/auth/platform/login',{tenant:'supervisor',email,password,code:await fresh()})
      const page=await supervisorPage(browser,browserCookie,width)
      const operator=page.locator('#agency-authentication')
      const errors=[]
      page.on('pageerror',error=>errors.push(error.message))
      await page.locator('#agency-select').selectOption(frozen.id)
      await page.locator('#authentication-overview summary').click()
      await page.locator('#authentication-overview').getByText(/yeeell/i).first().waitFor()
      await fit(page)
      await b(page.locator('#authentication-overview .factor-row').filter({hasText:'test'+width}),'認証設定を開く').click()
      await operator.getByText('test'+width+'（テスト）',{exact:false}).waitFor()
      await b(operator,'設定を閉じる').click()
      await b(page,'2段階認証の設定').click()
      await b(operator,'登録リンクを発行').click()
      await b(operator,'本人専用リンクを発行する').click()
      await b(operator,'認証リンクをコピー').click()
      const url=await page.evaluate(()=>window.copied)
      assert.ok(url.startsWith(origin+'/master/authenticator/#'))
      await fit(page)
      await b(operator,'リンクを隠す').click()
      assert.ok(await b(operator,'2段階認証をオンにする').isDisabled())
      const person=await browser.newPage({viewport:{width,height:840}})
      person.setDefaultTimeout(5500)
      person.on('pageerror',error=>errors.push(error.message))
      await person.goto(url);await person.getByLabel('現在のパスワード').fill(password)
      assert.equal(new URL(person.url()).hash,'')
      assert.equal(await person.locator('#factor-key').textContent(),'')
      await b(person,'本人確認して登録に進む').click()
      await person.locator('#factor-qr').waitFor()
      await fit(person)
      const secret=await person.locator('#factor-key').textContent()
      await person.getByLabel('新しい認証アプリの6桁コード').fill(await previousCode(secret))
      await b(person,'登録を完了する').click()
      await person.getByText(/登録が完了しました/).waitFor()
      assert.equal(await person.locator('#factor-key').textContent(),'')
      await b(operator,'状態を更新').click()
      await operator.getByText(/準備完了 1 \/ 1/).waitFor()
      await b(operator,'2段階認証をオンにする').click()
      await operator.getByLabel(/監督者ご本人の6桁コード/).fill(await fresh())
      await b(operator,'オンに変更する').click()
      await b(operator,'2段階認証をオフにする').waitFor()
      const loginViaBrowser=async requireFactor=>{
        await person.goto(origin+'/master/')
        const form=person.locator('#login')
        for(const [name,value] of Object.entries(demo.login))await form.locator('[name='+name+']').fill(value)
        assert.ok(await form.locator('#login-factor').isHidden())
        const submit=b(form,'ログイン')
        const tryLogin=async()=>{
          const response=person.waitForResponse(r=>r.url().endsWith('/api/v1/auth/master/login'))
          await submit.click()
          return (await response).status()
        }
        if(requireFactor){
          assert.equal(await tryLogin(),400)
          await form.locator('[name=code]').fill(generate(secret))
        }
        assert.equal(await tryLogin(),200)
        await form.waitFor({state:'detached'})
      }
      await loginViaBrowser(true)
      await operator.locator('summary').click()
      await operator.getByText('2段階認証を有効化',{exact:true}).waitFor()
      await operator.locator('h2').scrollIntoViewIfNeeded()
      await fit(page)
      if(process.env.AUTH_SHOTS)await operator.screenshot({path:join(process.env.AUTH_SHOTS,'auth-'+width+'.png')})
      await b(operator,'認証アプリの再登録リンクを発行').click()
      await operator.getByLabel(/監督者ご本人の6桁コード/).fill(await fresh())
      await b(operator,'本人専用リンクを発行する').click()
      await operator.getByText(/再登録待ち/).waitFor()
      await b(operator,'登録リンクを無効にする').click()
      await b(operator,'取り消しを確定').click()
      await operator.getByText('登録準備を取り消しました。').waitFor()
      await b(operator,'2段階認証をオフにする').click()
      await operator.getByLabel(/監督者ご本人の6桁コード/).fill(await fresh())
      await b(operator,'オフに変更する').click()
      await b(operator,'登録リンクを発行').waitFor()
      await loginViaBrowser(false)
      await page.locator('#agency-select').selectOption(frozen.id)
      assert.ok(await operator.isHidden())
      assert.deepEqual(errors,[])
      console.log('PASS',engine.name(),width,'supervisor and recipient, issue, activate, MFA login, revoke, switch off and password login')
    }finally{await browser.close()}
  }
  const multi=await make('multi')
  const prefix=multi.path.replace('/authentication','')
  const {result:extra}=await post(prefix+'/invite',{email:'another@example.test',role:'master',stores:[]},cookie,201)
  const group=async(action,props={},status=200)=>post(multi.path,{action,version:(await get(multi.path)).version,...props},cookie,status)
  assert.equal((await get(multi.path)).blocked,true)
  await group('issue',{target:(await get(multi.path)).masters[0].id},409)
  await post('/auth/activate',{invite:extra.url.split('#')[1],password})
  await post(prefix+'/approve',{target:extra.id},cookie)
  const team=(await get(multi.path)).masters
  assert.equal(team.length,2)
  const secrets=[]
  for(const person of team){
    const version=(await get(multi.path)).version
    const {result:issued}=await group('issue',{target:person.id})
    await post(multi.path,{action:'revoke',target:person.id,version},cookie,409)
    const link=issued.link.split('#')[1],{result:data}=await enter(link)
    await confirm(link,data.challenge,await previousCode(data.setup_key))
    secrets.push(data.setup_key)
    if(secrets.length===1)await group('enable',{code:await fresh()},409)
  }
  await group('enable',{code:await fresh()})
  await get('/session',multi.session,401)
  let logged
  for(const [i,person] of team.entries()){
    const args={...multi.login,email:person.email}
    assert.equal((await post('/auth/master/login',args,null,400)).result.code,'MFA_REQUIRED')
    logged=(await post('/auth/master/login',{...args,code:generate(secrets[i])})).cookie
  }
  assert.equal((await get('/agency-master',logged)).pair_requires_factor,true)
  const pair=await post('/agency-master/pair/invite',{addresses:['next1@example.test','next2@example.test'],mfa_required:false},logged,201)
  assert.equal(pair.result.mfa_required,true)
  assert.deepEqual(await snap(),before)
  await get('/session',frozen.session)
  await post('/auth/master/login',frozen.login)
  console.log('PASS pending invite, stale updates, multi-master enrollment, inherited policy, unaffected YEEELL session and password login')

}finally{
  if(server)await new Promise(resolve=>server.close(resolve))
  await Promise.allSettled([pool?.end(),owner?.end()])
  await pg.stop()
  await rm(dir,{recursive:true,force:true})
}
