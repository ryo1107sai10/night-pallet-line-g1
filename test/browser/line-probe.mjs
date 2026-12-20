import {chromium,webkit} from 'playwright'
import {createHmac,randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'

// Local signed events and intercepted LINE requests only. Never follow a real OA link.
export async function runProbes({shop,api,post,admin,bot,origin,setEndpoint,tasks,outbox,run,legacyEndpoint,capture,dbFor}){
  for(const [engine,width,digit] of [[chromium,1280,'4'],[webkit,390,'5']]){
    const phone=width<500,device=phone?'phone':'desktop'
    const store=await shop('テスト専用店 '+digit)
    bot.id=digit.repeat(10);bot.basic='@sample'+digit;bot.user='U'+digit.repeat(32)
    const user='U'+'9'.repeat(32)
    const base='/stores/'+store+'/connections'
    const {result:{id}}=await post(base,{owner_name:'検証法人',account_type:'unverified',management_authority:'検証用',channel_secret:'a'.repeat(32),
      token_type:'console',label:'テスト専用店',purpose:'recruitment',messaging_id:bot.id,access_token:'test-channel-token'},admin,201)
    const path=base+'/'+id
    const url=origin+'/api/v1/webhooks/line/'+id
    setEndpoint(url)
    const state=async()=> (await api(base))[0]
    const incoming=async(value,{who=user,event=randomUUID(),target=url,destination=bot.user,wrong=false,at=Date.now()}={})=>{
      const body=JSON.stringify({destination,events:[{webhookEventId:event,timestamp:at,source:{type:'user',userId:who},
        ...(typeof value==='string'?{type:'message',message:{id:randomUUID(),type:'text',text:value}}:{type:'postback',postback:value})}]})
      const signature=createHmac('sha256',(wrong?'b':'a').repeat(32)).update(body).digest('base64')
      const r=await fetch(target,{method:'POST',body,headers:{'Content-Type':'application/json','X-Line-Signature':signature}})
      assert.equal(r.status,wrong?401:200)
    }
    const ordinary=()=>dbFor(store,async db=>(await db.query(`SELECT auto_enabled,contract_active,delivery_version,
      (SELECT count(*) FROM webhook_event WHERE channel_id=$1) AS events,
      (SELECT count(*) FROM workflow_contact WHERE channel_id=$1) AS contacts,
      (SELECT count(*) FROM interview_booking WHERE store_id=$2) AS booked,
      (SELECT count(*) FROM service_delivery WHERE store_id=$2) AS notices,
      (SELECT count(*) FROM interview_google_sync WHERE store_id=$2) AS sync,
      (SELECT count(*) FROM recruitment_intake_run WHERE store_id=$2) AS intake,
      (SELECT count(*) FROM applicant_send WHERE store_id=$2) AS sent
      FROM store WHERE id=$2`,[id,store])).rows[0])
    const initial=await ordinary(),pushes=outbox.length
    const browser=await engine.launch({executablePath:phone?process.env.NPL_WEBKIT_EXEC:process.env.NPL_CHROMIUM_EXEC})
    try{
      const page=await browser.newPage({viewport:{width,height:844},isMobile:phone,hasTouch:phone,locale:'ja-JP'})
      const errors=[],links=[]
      page.setDefaultTimeout(8000)
      page.on('pageerror',e=>errors.push(e.message))
      await page.route('**/*',route=>{
        const dest=route.request().url()
        if(dest.startsWith(origin+'/'))return route.continue()
        if(dest.startsWith('https://line.me/R/oaMessage/')){
          links.push(new URL(dest))
          return route.fulfill({status:204})
        }
        errors.push(new URL(dest).hostname)
        return route.abort()
      })
      const [name,value]=admin.split('=')
      await page.context().addCookies([{name,value,url:origin,httpOnly:true,sameSite:'Strict'}])
      await page.goto(origin+'/agency-line/?store='+store)
      const root=page.locator('.line-diagnosis'),form=root.locator('form'),card=root.locator('.ld-probe')
      const button=name=>root.getByRole('button',{name,exact:true})
      const stage=v=>root.locator('[data-probe="'+v+'"]').waitFor()
      const start=()=>button(phone?'LINEを開いて接続テストを開始':'接続テストを開始')
      await form.waitFor()
      assert(await start().isDisabled())
      for(const b of (await form.locator('input[type=checkbox]').all()).slice(0,3))await b.check()
      await button('確認結果を保存').click()
      await root.locator('[data-stage=test]').waitFor({state:'attached'})
      await page.waitForFunction(()=>document.querySelector('.ld-probe button')?.disabled===false)
      assert.equal(await root.locator('.ld-advanced[open]').count(),0)
      assert.equal(await root.getByText(/QR/).count(),0)
      await capture(card,'start-'+width)
      const issuing=page.waitForResponse(r=>r.url().endsWith('/connection-probe')&&r.request().method()==='POST')
      await start().click()
      const reply=await issuing
      if(!reply.ok())throw Error('probe start '+reply.status()+' '+(await reply.json()).code)
      await stage('waiting')
      let text
      if(phone){
        for(let n=0;n<40&&!links.length;n++)await page.waitForTimeout(75)
        assert.equal(links.length,1)
        assert.equal(decodeURIComponent(links[0].pathname),'/R/oaMessage/'+bot.basic+'/')
        text=decodeURIComponent(links[0].search.slice(1))
        assert(/^接続テスト E-[\w-]{43}$/.test(text))
      }else{
        text=await card.locator('.ld-pin').innerText()
        assert(/^テスト [0-9]{6}$/.test(text))
        assert.equal(links.length,0)
      }
      assert(await root.evaluate(e=>e.scrollWidth<=e.clientWidth+1&&e.getBoundingClientRect().right<=innerWidth+1))
      await capture(card,'waiting-'+width)
      assert.equal(outbox.length,pushes)
      assert(!(JSON.stringify(await api(path+'/diagnostics'))).includes(text.split(' ')[1]))
      await incoming(text,{target:legacyEndpoint,destination:'U'+'1'.repeat(32)})
      await incoming(text,{wrong:true})
      await incoming(text,{at:Date.now()-600000})
      assert.equal(tasks.length,0)
      if(!phone){
        const event=randomUUID()
        for(let i=0;i<2;i++)await incoming('テスト 000000',{event})
        assert.equal((await api(path+'/diagnostics')).probe.mistakes,1)
        assert.equal(tasks.length,0)
      }
      const event=randomUUID()
      await incoming(text,{event})
      await incoming(text,{event})
      await incoming(text,{who:'U'+'3'.repeat(32)})
      assert.equal(tasks.length,1)
      const task=tasks.shift()
      assert.deepEqual(task,{channel:id,source:'connection'})
      await Promise.all([run(task),run(task)])
      assert.equal(outbox.length,pushes+1)
      const send=outbox.at(-1)
      assert.equal(send.to,user)
      const confirm=send.messages[0].template.actions[0]
      assert.equal(confirm.label,'メッセージが届きました')
      assert.equal(confirm.type,'postback')
      const data=confirm.data
      await stage('accepted')
      await capture(card,'receipt-'+width)
      await incoming({data},{who:'U'+'3'.repeat(32)})
      await incoming({data:data+'X'})
      await incoming({data},{at:Date.now()-600000})
      assert.equal((await state()).status,'pending')
      assert(await form.locator('[name=non_developer]').isDisabled())
      await incoming({data})
      await incoming({data})
      await stage('complete')
      await capture(card,'complete-'+width)
      assert(await form.locator('[name=non_developer]').isChecked())
      const after=await state()
      assert.equal(after.status,'connected')
      await page.reload()
      await stage('complete')
      assert.deepEqual(await state(),after)
      assert.deepEqual(await ordinary(),initial)
      assert.equal(outbox.length,pushes+1)
      assert.deepEqual(errors,[])
      console.log(engine.name(),width,'1 signed message, one push, same-user receipt; no QR, duplicate, cross-store, intake or calendar effects')
      if(phone)continue
      const issue=async()=> (await post(path+'/connection-probe',{purpose:'recruitment',revision:after.revision,device},admin,201)).result
      const blocked=await issue()
      for(let n=0;n<5;n++)await incoming('テスト 000000')
      await incoming(blocked.text)
      assert.equal((await api(path+'/diagnostics')).probe.failure,'attempts')
      const expired=await issue()
      await dbFor(store,db=>db.query("UPDATE line_probe SET expires_at=now()-interval '1 second' WHERE id=$1",[expired.id]))
      await incoming(expired.text)
      assert.equal(tasks.length,0)
      const limited=await issue()
      bot.usage=180
      await dbFor(store,db=>db.query('UPDATE store SET monthly_limit=NULL,notification_reserve_percent=10 WHERE id=$1',[store]))
      await incoming(limited.text)
      await run(tasks.shift())
      bot.usage=1
      assert.match((await api(path+'/diagnostics')).probe.failure,/面接通知/)
      const exhausted=await issue()
      bot.usage=200
      await incoming(exhausted.text)
      await run(tasks.shift())
      bot.usage=1
      assert.match((await api(path+'/diagnostics')).probe.failure,/月間通数/)
      const replay=await issue()
      await post(path+'/connection-probe',{purpose:'recruitment',revision:after.revision,device},admin,429)
      await incoming(expired.text)
      assert.equal(tasks.length,0)
      assert.notEqual(replay.text,expired.text)
      assert.equal(outbox.length,pushes+1)
      assert.deepEqual(await ordinary(),initial)
      assert.equal((await state()).status,'connected')
      console.log('5-attempt, reissue and expiry guards, interview reserve, exhausted LINE budget and existing connection preserved')
    }finally{await browser.close()}
  }
}
