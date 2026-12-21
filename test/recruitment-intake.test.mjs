import {finishInterview,freshInterviewCookie} from './helpers/interview-confirm.mjs'
import {previousCode} from './helpers/totp.mjs'
import assert from 'node:assert/strict'
import {createHmac,randomBytes,randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {before,after,test} from 'node:test'
import EmbeddedPostgres from 'embedded-postgres'
import {Secret,TOTP} from 'otpauth'
import {createApp} from '../dist/app.js'
import {keyed,poolFor,scope,tx,seal,unseal} from '../dist/core.js'
import {bootstrap,migrate} from '../dist/setup.js'
import {LineAPI} from '../dist/line.js'
import {workOnce} from '../dist/jobs.js'
import {intakeTemplate,normalizeAnswer,unblockSettings,intakeAgeRetry,intakeAgeReview} from '../public/studio/interview-intake-template.mjs'

const origin='https://example.test',cfg={origin,master:randomBytes(32),external:true,automation:true}
const bot='U'+'1'.repeat(32),user='U'+'2'.repeat(32),other='U'+'3'.repeat(32)
const lineSecret='a'.repeat(32),password='Synthetic-local-password-2026!'
const consoleChecks={ownership_verified:true,provider_verified:true,redelivery_enabled:true,auto_reply_checked:true,non_developer:true,delivery_confirmed:true,token_verified:true,webhook_verified:true}
const pushes=[]
const line=new LineAPI(async(url,opts)=>{
  switch(new URL(url).pathname){
    case '/v2/oauth/verify':return Response.json({client_id:'1234567890'})
    case '/v2/bot/info':return Response.json({userId:bot,basicId:'@agefixture'})
    case '/v2/bot/message/quota':return Response.json({type:'limited',value:1000})
    case '/v2/bot/message/quota/consumption':return Response.json({totalUsage:0})
    case '/v2/bot/message/push':pushes.push(JSON.parse(opts.body));return Response.json({})
    default:throw new Error('Unexpected LINE request')
  }
})
let pg,owner,pool,dir,server,base,admin,tenant,store,connection,url
const wait=()=>new Promise(resolve=>setTimeout(resolve,8))
const call=async(path,{method='GET',data,cookie=admin}={})=>{
  const response=await fetch(base+'/api/v1'+path,{method,headers:{Origin:origin,...(cookie?{Cookie:cookie}:{}),...(data===undefined?{}:{'Content-Type':'application/json','Idempotency-Key':randomUUID()})},body:data===undefined?undefined:JSON.stringify(data)})
  return {status:response.status,data:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]}
}
const expect=(res,status)=>{assert.equal(res.status,status,JSON.stringify(res.data));return res.data}
const read=(sql,args=[])=>tx(pool,async db=>{await scope(db,tenant,store);return db.query(sql,args)})
const worker=()=>workOnce(pool,cfg,line)
const sent=who=>pushes.filter(p=>p.to===who).map(p=>p.messages[0])
const latest=who=>sent(who).at(-1)
async function inbound(who,type,text,eventId=randomUUID(),follow){
  await wait()
  const raw=JSON.stringify({destination:bot,events:[{webhookEventId:eventId,type,timestamp:Date.now(),source:{type:'user',userId:who},...(follow?{follow}:{}),...(text!==undefined?{message:{id:randomUUID(),type:'text',text}}:{})}]})
  const response=await fetch(base+'/api/v1/webhooks/line/'+connection,{method:'POST',headers:{'Content-Type':'application/json','X-Line-Signature':createHmac('sha256',lineSecret).update(raw).digest('base64')},body:raw})
  assert.equal(response.status,200)
  await worker()
}
before(async()=>{
  const probe=createServer().listen(0,'127.0.0.1')
  await new Promise(resolve=>probe.once('listening',resolve));const port=probe.address().port
  await new Promise(resolve=>probe.close(resolve))
  dir=await mkdtemp(join(tmpdir(),'npl-intake-'))
  pg=new EmbeddedPostgres({databaseDir:join(dir,'db'),user:'night_owner',password:'owner-test',port,persistent:true,authMethod:'scram-sha-256',initdbFlags:['--locale=C','--encoding=UTF8'],postgresFlags:['-h','127.0.0.1','-c','unix_socket_directories='],onLog:()=>{}})
  await pg.initialise();await pg.start()
  owner=poolFor('postgresql://night_owner:owner-test@127.0.0.1:'+port+'/postgres')
  await owner.query("CREATE ROLE night_app LOGIN NOBYPASSRLS PASSWORD 'app-test'")
  pool=poolFor('postgresql://night_app:app-test@127.0.0.1:'+port+'/postgres');await migrate(owner,'night_app')
  server=createApp(pool,cfg,line).listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));base='http://127.0.0.1:'+server.address().port
  const invitation=await bootstrap(owner,cfg,{slug:'intake',name:'架空法人',email:'operator@example.test'})
  expect(await call('/auth/activate',{cookie:null,method:'POST',data:{invite:invitation.invite_code,password,code:await previousCode(invitation.setup_key)}}),200)
  const auth=await call('/auth/login',{cookie:null,method:'POST',data:{tenant:'intake',email:'operator@example.test',password,code:new TOTP({secret:Secret.fromBase32(invitation.setup_key)}).generate()}})
  expect(auth,200);admin=auth.cookie
  tenant=expect(await call('/session'),200).tenant.id
  store=expect(await call('/stores',{method:'POST',data:{name:'サンプル事業所',address:'東京都',business_type:'接客飲食',responsible:'担当者',timezone:'Asia/Tokyo',cutoff:'06:00'}}),201).id
  connection=expect(await call('/stores/'+store+'/connections',{method:'POST',data:{owner_name:'架空法人',provider_id:'provider',account_type:'unverified',management_authority:'検証用',channel_secret:lineSecret,token_type:'console',label:'採用OA',purpose:'recruitment',messaging_id:'1234567890',access_token:'test-channel-token'}}),201).id
  await read('UPDATE channel SET checks=$2,bot_user_id=$3 WHERE id=$1',[connection,consoleChecks,bot])
  await read("UPDATE store SET eligible_at=now(),contract_active=true,auto_enabled=true,auto_enabled_at=now(),monthly_limit=1000,forms_enabled=true,recruitment_enabled=true,interviews_enabled=true,token_interviews_enabled=true,reminders_enabled=true WHERE id=$1",[store])
  url='/stores/'+store+'/recruitment-intake'
})
after(async()=>{if(server)await new Promise(resolve=>server.close(resolve));await Promise.allSettled([pool?.end(),owner?.end()]);if(pg)await pg.stop();if(dir)await rm(dir,{recursive:true,force:true})})

test('匿名テンプレートの下書き・公開、LINEで一問ずつ回答、予約と3時間前カード・OKまで',async()=>{
  const initial=expect(await call(url+'/'+connection),200)
  assert.equal(initial.revision,0);assert.equal(initial.active,false)
  assert.deepEqual(expect(await call(url),200),[],'未保存のテンプレートは一覧に出さない')
  expect(await call(url,{cookie:null}),401)
  const draft=expect(await call(url,{method:'PUT',data:{channel:connection,revision:0,settings:{...intakeTemplate,faqUrl:'https://example.test/faq',mapUrl:'https://example.test/map'}}}),200)
  assert.equal(draft.active,false);assert.equal(pushes.length,0)
  const savedList=expect(await call(url),200);assert.equal(savedList.length,1);assert.equal(savedList[0].channel_id,connection);assert.equal(savedList[0].revision,draft.revision);assert.equal(savedList[0].active,false);assert.equal(savedList[0].stopped,false);assert.ok(!Object.hasOwn(savedList[0],'draft'));assert.ok(!Object.hasOwn(savedList[0],'credentials'))
  const otherStore=expect(await call('/stores',{method:'POST',data:{name:'別のサンプル事業所',address:'東京都',business_type:'接客飲食',responsible:'担当者',timezone:'Asia/Tokyo',cutoff:'06:00'}}),201).id
  assert.deepEqual(expect(await call('/stores/'+otherStore+'/recruitment-intake'),200),[],'同一法人の他店の下書きを表示しない')
  assert.deepEqual(expect(await call('/stores/'+store+'/scenarios?summary=1'),200),[],'トーク型の下書きは通常シナリオと二重登録しない')
  const stale=await call(url+'/action',{method:'POST',data:{channel:connection,revision:99,action:'publish'}})
  assert.equal(stale.status,409)
  const live=expect(await call(url+'/action',{method:'POST',data:{channel:connection,revision:draft.revision,action:'publish'}}),200)
  assert.equal(live.active,true)
  const publishedList=expect(await call(url),200);assert.equal(publishedList.length,1);assert.equal(publishedList[0].active,true);assert.equal(publishedList[0].live_revision,live.live_revision)
  const forms=expect(await call('/stores/'+store+'/workflows/recruitment/forms'),200)
  assert.equal(forms.forms.length,0,'チャット専用フォームが通常フォームに混入しない')
  await inbound(user,'follow')
  assert.match(latest(user).text,/サンプル事業所/);assert.equal(latest(user).quickReply.items[0].action.text,'応募する')
  await inbound(user,'message','応募する')
  assert.match(latest(user).text,/氏名・最寄駅・年齢/)
  await inbound(user,'message','通知ありで応募')
  assert.match(latest(user).text,/お名前/)
  const beforeOldChoice=sent(user).length
  await inbound(user,'message','年齢選択：25歳')
  assert.equal(sent(user).length,beforeOldChoice,'A stale age choice cannot be stored as a name')
  const nameEvent=randomUUID()
  await inbound(user,'message','架空応募者', nameEvent)
  assert.match(latest(user).text,/最寄駅/)
  const count=sent(user).length
  await inbound(user,'message','架空応募者',nameEvent)
  assert.equal(sent(user).length,count,'同じWebhookを二度処理しない')
  await inbound(user,'message','架空駅')
  assert.match(latest(user).text,/ご年齢/)
  assert.ok(!latest(user).text.includes(origin+'/age/'+connection))
  assert.equal(latest(user).quickReply,undefined,'年齢質問は選択ボタンなし')
  // Previously issued URLs and legacy in-flight encrypted answers remain valid.
  const picker=await fetch(base+'/age/'+connection)
  assert.equal(picker.status,200)
  assert.equal(picker.headers.get('referrer-policy'),'no-referrer')
  assert.match(await picker.text(),/id="applicant-age"/)
  assert.equal(expect(await call('/interview-link/'+connection+'/reissue-info',{cookie:null}),200).chat,'https://line.me/R/oaMessage/%40agefixture')
  const run=(await read('SELECT id,stage FROM recruitment_intake_run WHERE channel_id=$1 AND applicant_key=$2',[connection,keyed(cfg,'interview:'+connection+':'+user)])).rows[0]
  assert.equal(run.stage,'age','選択ページを開くだけでは回答を記録しない')
  await read('UPDATE recruitment_intake_run SET answers_box=$2 WHERE id=$1',[run.id,seal(cfg,'intake-run:'+run.id,JSON.stringify({name:'架空応募者',station:'架空駅'}))])
  // Old range buttons do not submit an age or consume the retry budget.
  await inbound(user,'message','年齢選択：25〜29歳')
  assert.ok(latest(user).text.startsWith(intakeAgeRetry))
  assert.equal((await read('SELECT count(*)::int AS n FROM workflow_response')).rows[0].n,0)
  await inbound(user,'message','２５さいです！')
  assert.match(latest(user).text,/架空応募者さま/)
  const token=latest(user).text.match(/\?t=([A-Za-z0-9_-]{43})/)?.[1]
  assert.ok(token)
  const rows=(await read("SELECT id,answers_box FROM workflow_response")).rows
  assert.equal(rows.length,1)
  const answers=JSON.parse(unseal(cfg,'form-response:'+rows[0].id,rows[0].answers_box)).answers
  assert.deepEqual(answers.map(x=>x.value),['架空応募者','架空駅','25'])
  assert.equal((await read('SELECT count(*)::int AS n FROM webhook_event WHERE intake_phrase_box IS NOT NULL')).rows[0].n,0)
  assert.equal((await read('SELECT answers_box FROM recruitment_intake_run WHERE channel_id=$1',[connection])).rows[0].answers_box,null)
  const future=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(Date.now()+3*86400000))
  const slot=expect(await call('/stores/'+store+'/interviews/slots',{method:'POST',data:{channel:connection,starts_at:future+'T19:00:00+09:00',ends_at:future+'T19:30:00+09:00',instructions:'検証会場',published:true}}),201)
  const redeemed=await call('/interview-link/'+connection+'/redeem',{cookie:null,method:'POST',data:{token}})
  expect(redeemed,200)
  assert.equal(expect(await call('/interview/form',{cookie:redeemed.cookie}),200),null)
  const input={slot:slot.id,name:'架空応募者'}
  const result=await call('/interview/bookings',{cookie:redeemed.cookie,method:'POST',data:input})
  const booking=expect(await finishInterview({pool,cfg,line,base,secret:lineSecret,cookie:redeemed.cookie,result,input}),201)
  await worker()
  assert.equal(latest(user).type,'flex')
  assert.deepEqual(latest(user).contents.footer.contents.map(b=>b.action.label),['予約の変更・キャンセル','よくある質問','お店の地図'])
  const reminder=(await read("SELECT id,next_at FROM service_delivery WHERE object_id=$1 AND kind='interview_reminder_3h'",[booking.id])).rows[0]
  assert.equal(+reminder.next_at,Date.parse(future+'T19:00:00+09:00')-3*3600000)
  // Advance only this isolated fake appointment to the scheduled send time.
  await read("UPDATE interview_slot SET starts_at=now()+interval '179 minutes',ends_at=now()+interval '209 minutes' WHERE id=$1",[slot.id])
  await read("UPDATE service_delivery SET next_at=now(),expires_at=now()+interval '20 minutes' WHERE id=$1",[reminder.id])
  await worker()
  assert.match(latest(user).contents.body.contents[0].text,/3時間前/)
  assert.equal(latest(user).quickReply.items[0].action.label,'OK')
  await inbound(user,'message','面談確認OK')
  const proof=(await read('SELECT arrival_confirmed_revision,revision FROM interview_booking WHERE id=$1',[booking.id])).rows[0]
  assert.equal(proof.arrival_confirmed_revision,proof.revision)
  await inbound(other,'message','面談確認OK')
  const countBefore=sent(other).length
  await inbound(other,'message','応募する');assert.equal(sent(other).length,countBefore+1)
  await inbound(other,'message','通知なしで応募');assert.match(latest(other).text,/お名前/)
  await inbound(other,'message','別人')
  await inbound(other,'message','応募取消')
  assert.equal((await read('SELECT stage,answers_box FROM recruitment_intake_run WHERE channel_id=$1 AND applicant_key=$2',[connection,keyed(cfg,'interview:'+connection+':'+other)])).rows[0].stage,'cancelled')
  const afterCancel=sent(other).length
  await inbound(other,'message','架空駅')
  assert.equal(sent(other).length,afterCancel)
  const current=expect(await call(url+'/'+connection),200)
  const stopped=expect(await call(url+'/action',{method:'POST',data:{channel:connection,revision:current.revision,action:'stop'}}),200)
  assert.equal(stopped.active,false)
  const stoppedList=expect(await call(url),200);assert.equal(stoppedList.length,1);assert.equal(stoppedList[0].stopped,true);assert.equal(stoppedList[0].active,false)
  await inbound(other,'message','応募する')
  assert.equal(sent(other).length,afterCancel)
})

test('ブロック解除は共通の型で再開し、専用文面・OFF・明示停止・既存応募・重複再送を安全に扱う',async()=>{
  const newUser='U'+'4'.repeat(32),customUser='U'+'5'.repeat(32),stoppedUser='U'+'6'.repeat(32),offUser='U'+'7'.repeat(32)
  const release=(who,id=randomUUID(),flag=true)=>inbound(who,'follow',undefined,id,{isUnblocked:flag})
  const saveAndPublish=async settings=>{const old=expect(await call(url+'/'+connection),200);const saved=expect(await call(url,{method:'PUT',data:{channel:connection,revision:old.revision,settings}}),200);return expect(await call(url+'/action',{method:'POST',data:{channel:connection,revision:saved.revision,action:'publish'}}),200)}
  const original=expect(await call(url+'/'+connection),200).draft
  assert.equal(unblockSettings(original).mode,'same')
  await saveAndPublish(original)
  await inbound(newUser,'follow');const greeting=latest(newUser).text,initial=sent(newUser).length
  await inbound(newUser,'unfollow');assert.equal(sent(newUser).length,initial)
  const releaseId=randomUUID();await release(newUser,releaseId);assert.equal(latest(newUser).text,greeting);assert.equal(sent(newUser).length,initial+1)
  await release(newUser,releaseId);assert.equal(sent(newUser).length,initial+1,'同じ解除イベントで重複送信しない')
  await inbound(newUser,'message','応募する');assert.match(latest(newUser).text,/応募に必要な情報/)
  await inbound(newUser,'message','通知なしで応募');assert.equal(latest(newUser).text,original.name)
  const count=(await read('SELECT count(*)::int AS n FROM workflow_response')).rows[0].n
  await inbound(user,'unfollow');await release(user);await inbound(user,'message','応募する');await inbound(user,'message','通知なしで応募');assert.match(latest(user).text,/回答済み/);assert.equal((await read('SELECT count(*)::int AS n FROM workflow_response')).rows[0].n,count,'以前の回答を重複作成しない')
  const customized={...original,unblock:{...unblockSettings(original),mode:'custom',greeting:'再開のご案内：{{store}}',name:'再開時のお名前を入力',station:'再開時の駅名を入力',age:'再開時の年齢を入力',thanks:'{{name}}さん、再開用の予約はこちらです。'}}
  await saveAndPublish(customized);assert.equal(expect(await call(url),200)[0].unblock_mode,'custom')
  await inbound(customUser,'follow');assert.equal(latest(customUser).text,greeting,'新規友だちは共通の文面のまま')
  await inbound(customUser,'unfollow');await release(customUser,randomUUID(),false);assert.match(latest(customUser).text,/再開のご案内/,'フラグが不正確でも直前のブロック履歴で解除を識別する')
  await inbound(customUser,'message','応募する');await inbound(customUser,'message','通知なしで応募');assert.equal(latest(customUser).text,customized.unblock.name)
  await inbound(customUser,'message','架空応募者復帰');assert.equal(latest(customUser).text,customized.unblock.station)
  await inbound(customUser,'message','架空駅');assert.ok(latest(customUser).text.startsWith(customized.unblock.age));assert.equal(latest(customUser).quickReply,undefined)
  await inbound(customUser,'message','二十五才です！');assert.match(latest(customUser).text,/再開用の予約/);assert.equal((await read('SELECT count(*)::int AS n FROM workflow_response')).rows[0].n,count+1)
  await inbound(stoppedUser,'follow');await inbound(stoppedUser,'message','全配信停止');const stoppedCount=sent(stoppedUser).length
  await inbound(stoppedUser,'unfollow');await release(stoppedUser);assert.equal(sent(stoppedUser).length,stoppedCount,'明示的な全配信停止を解除だけで変更しない')
  await saveAndPublish({...customized,unblock:{...customized.unblock,mode:'off'}})
  await inbound(offUser,'follow');const offCount=sent(offUser).length;await inbound(offUser,'unfollow');await release(offUser);assert.equal(sent(offUser).length,offCount)
  await inbound(offUser,'message','応募する');assert.match(latest(offUser).text,/応募に必要な情報/,'OFFでも本人からの応募は妨げない')
})

test('年齢は表記揺れを認識し、回答者の氏名・最寄駅は原文のまま扱う',()=>{
  assert.equal(normalizeAnswer('age','２５'),'25')
  assert.equal(normalizeAnswer('age','25歳'),'25')
  assert.equal(normalizeAnswer('age','121'),null)
  assert.equal(normalizeAnswer('name','髙橋'),'髙橋')
  assert.equal(normalizeAnswer('station',''),null)
})

test('面談までの基本型は年齢条件を満たす場合だけ予約URLを案内し、再応募でも条件未満を担当確認にする',async()=>{
  const old=expect(await call(url+'/'+connection),200),settings={...intakeTemplate,ageGate:{minAge:20,holdMessage:'年齢条件を担当者が確認します。'}}
  expect(await call(url,{method:'PUT',data:{channel:connection,revision:old.revision,settings:{...settings,ageGate:{...settings.ageGate,minAge:0}}}}),400)
  const saved=expect(await call(url,{method:'PUT',data:{channel:connection,revision:old.revision,settings}}),200)
  expect(await call(url+'/action',{method:'POST',data:{channel:connection,revision:saved.revision,action:'publish'}}),200)
  const under='U'+'8'.repeat(32),boundary='U'+'9'.repeat(32)
  for(const [who,age] of [[under,'19'],[boundary,'２０']]){
    await inbound(who,'follow');await inbound(who,'message','応募する');await inbound(who,'message','通知ありで応募');await inbound(who,'message','架空応募者');await inbound(who,'message','架空駅')
    await inbound(who,'message',who===under?'十九才です':age)
  }
  assert.equal(latest(under).text,settings.ageGate.holdMessage);assert.doesNotMatch(latest(under).text,/\/reserve\//)
  assert.match(latest(boundary).text,/\/reserve\//)
  await inbound(under,'unfollow');await inbound(under,'follow',undefined,randomUUID(),{isUnblocked:true});await inbound(under,'message','応募する');await inbound(under,'message','通知ありで応募');assert.equal(latest(under).text,settings.ageGate.holdMessage)
})


test('LINEトーク型の上限年齢と範囲指定を検証し、ブロック解除時も同じ上限で分ける',async()=>{
  const old=expect(await call(url+'/'+connection),200),settings={...intakeTemplate,ageGate:{maxAge:30,holdMessage:'上限条件を担当者が確認します。'}}
  expect(await call(url,{method:'PUT',data:{channel:connection,revision:old.revision,settings:{...settings,ageGate:{...settings.ageGate,minAge:31}}}}),400)
  const saved=expect(await call(url,{method:'PUT',data:{channel:connection,revision:old.revision,settings}}),200)
  expect(await call(url+'/action',{method:'POST',data:{channel:connection,revision:saved.revision,action:'publish'}}),200)
  const boundary='U'+randomUUID().replaceAll('-',''),over='U'+randomUUID().replaceAll('-','')
  for(const [who,age] of [[boundary,'30'],[over,'31']]){
    await inbound(who,'follow');await inbound(who,'message','応募する');await inbound(who,'message','通知ありで応募');await inbound(who,'message','架空応募者');await inbound(who,'message','架空駅')
    await inbound(who,'message',age+'サイです！')
  }
  assert.match(latest(boundary).text,/\/reserve\//)
  assert.equal(latest(over).text,settings.ageGate.holdMessage)
  const holdCount=sent(over).length;await inbound(over,'message','面談予約');assert.equal(sent(over).length,holdCount)
  await inbound(over,'unfollow');await inbound(over,'follow',undefined,randomUUID(),{isUnblocked:true});await inbound(over,'message','応募する');await inbound(over,'message','通知ありで応募');assert.equal(latest(over).text,settings.ageGate.holdMessage)
})


test('二度の曖昧な入力を担当者確認に保留し、予約を発行せず管理者が再入力を依頼できる',async()=>{
  const who='U'+randomUUID().replaceAll('-','')
  const root=url+'/age-reviews'
  const subject=keyed(cfg,'interview:'+connection+':'+who)
  const bookingLinks=async()=>Number((await read('SELECT count(*)::int AS n FROM interview_link_token WHERE channel_id=$1 AND applicant_key=$2',[connection,subject])).rows[0].n)
  for(const [type,value] of [['follow',undefined],['message','応募する'],['message','通知ありで応募'],['message','架空確認者'],['message','架空駅']])await inbound(who,type,value)
  assert.equal(latest(who).quickReply,undefined)
  await inbound(who,'message','今年25歳')
  assert.ok(latest(who).text.startsWith(intakeAgeRetry))
  const firstRetry=sent(who).length
  const invalid=randomUUID()
  await inbound(who,'message','25〜29歳',invalid)
  assert.equal(latest(who).text,intakeAgeReview)
  await inbound(who,'message','25〜29歳',invalid)
  assert.equal(sent(who).length,firstRetry+1,'重複配送で二重通知しない')
  assert.equal(await bookingLinks(),0)
  assert.equal((await read('SELECT count(*)::int AS n FROM workflow_response WHERE channel_id=$1 AND subject=$2',[connection,subject])).rows[0].n,0)
  await inbound(who,'message','25歳')
  await inbound(who,'message','面談予約')
  assert.equal(sent(who).length,firstRetry+1,'保留中は自動受付・直接予約リンクを発行しない')
  assert.equal(await bookingLinks(),0)
  expect(await call(root,{cookie:null}),401)
  const reviews=expect(await call(root),200)
  assert.equal(reviews.length,1);assert.equal(reviews[0].name,'架空確認者')
  const another=expect(await call('/stores',{method:'POST',data:{name:'別店舗',address:'東京都',business_type:'検証',responsible:'担当者',timezone:'Asia/Tokyo',cutoff:'06:00'}}),201).id
  assert.deepEqual(expect(await call('/stores/'+another+'/recruitment-intake/age-reviews'),200),[])
  expect(await call('/stores/'+another+'/recruitment-intake/age-reviews/'+reviews[0].id+'/resume',{method:'POST',data:{revision:reviews[0].revision}}),404)
  expect(await call(root+'/'+reviews[0].id+'/resume',{method:'POST',data:{revision:reviews[0].revision+1}}),409)
  expect(await call(root+'/'+reviews[0].id+'/resume',{method:'POST',data:{revision:reviews[0].revision}}),200)
  await worker()
  assert.ok(latest(who).text.startsWith(intakeAgeRetry));assert.equal(latest(who).quickReply,undefined)
  assert.deepEqual(expect(await call(root),200),[])
  await inbound(who,'message','25才です。')
  assert.match(latest(who).text,/\/reserve\//)
  assert.equal(await bookingLinks(),1)
  const response=(await read('SELECT id,answers_box FROM workflow_response WHERE channel_id=$1 AND subject=$2',[connection,subject])).rows[0]
  const answers=JSON.parse(unseal(cfg,'form-response:'+response.id,response.answers_box)).answers
  assert.deepEqual(answers.map(x=>x.value),['架空確認者','架空駅','25'])
})

test('初心者向けの全体図と重複検出・初回未予約のみ1通・再公開時に進行中の応募を保護',async()=>{
  const {reminderDraft}=await import('../public/studio/guidance.mjs')
  const {starter}=await import('../public/studio/engine.mjs')
  const path='/stores/'+store,root=path+'/scenarios'
  const post=(endpoint,data)=>call(endpoint,{method:'POST',data})
  const fixture={
    start:'2026-12-12T12:00',bookingAt:'',dayCount:0,weekCount:0,booked:false,consent:true,
    adult:true,responded:false,assigned:true,stopped:false,marketingStopped:false,blocked:false,
    human:false,cancelled:false,bookingLinkValid:true,tags:[],
    values:{name:'テスト応募者',store:'検証店',staff:'担当',booking:'12月18日 18:00',price:'',
      booking_url:'https://example.test/booking',interview_link:'https://example.test/reserve/sample'}}
  async function approve(graph){
    const start=expect(await post(root,graph),201)
    const step=root+'/'+start.id+'/transition'
    const next=expect(await post(step,{revision:start.revision,action:'test',fixture}),200)
    const approved=expect(await post(step,{revision:next.revision,action:'approve'}),200)
    return {id:start.id,publish:reason=>post(step,{revision:approved.revision,action:'publish',reason})}
  }
  const fetchMap=()=>call(path+'/studio-map')
  expect(await call(path+'/studio-map',{cookie:null}),401)
  const intro=expect(await call(url+'/'+connection),200)
  const draft=reminderDraft(connection,'未予約のご案内\n{{interview_link}}')
  const first=await approve(draft)
  expect(await first.publish(),200)
  const ready=()=>call(root+'/'+first.id+'/readiness')
  assert.ok(!expect(await ready(),200).draft.issues.some(i=>i.code==='form_missing'))
  await read("UPDATE store SET forms_enabled=false WHERE id=$1",[store])
  assert.ok(expect(await ready(),200).draft.issues.some(i=>i.code==='forms_off'))
  await read("UPDATE store SET forms_enabled=true WHERE id=$1",[store])
  const again=await approve({...draft,name:'同じ目的の追加案内'})
  const review=expect(await call(root+'/'+again.id+'/publication-review'),200)
  assert.match(review.blocked,/未予約/)
  expect(await again.publish('重複の禁止を確認'),409)
  const booking=await approve({...starter('recruitment'),channel:connection})
  const conflict=expect(await call(root+'/'+booking.id+'/publication-review'),200)
  assert.equal(conflict.confirm,intro.live.confirm)
  expect(await booking.publish(),409)
  const map=expect(await fetchMap(),200)
  assert.equal(map.find(s=>s.id===first.id).live.nodes[2].id,'notice')
  assert.equal(map.find(s=>s.id===again.id).live,null)
  const original=map.find(s=>s.id===first.id)
  assert.equal(original.creator,'自分')
  const source={store,id:first.id,revision:original.revision}
  expect(await post(root,{graph:draft,copy_from:{...source,store:randomUUID()}}),404)
  expect(await post(root,{graph:draft,copy_from:{...source,revision:source.revision+1}}),409)
  const clone=expect(await post(root,{graph:draft,copy_from:source}),201)
  assert.equal(clone.published_version,null)
  const logged=await read("SELECT details FROM audit WHERE operation='scenario.create' AND object_id=$1",[clone.id])
  assert.deepEqual(logged.rows[0].details.copy_from,source)
  const newWho=()=>'U'+randomUUID().replaceAll('-','')
  const apply=async(age='25歳',consent=true)=>{
    const who=newWho()
    await inbound(who,'follow')
    for(const text of ['応募する',consent?'通知ありで応募':'通知なしで応募','架空応募者','架空駅',age])await inbound(who,'message',text)
    return who
  }
  const pending=newWho()
  await inbound(pending,'follow');await inbound(pending,'message','応募する')
  expect(await post(url+'/action',{channel:connection,revision:intro.revision,action:'publish',protectExisting:true}),409)
  assert.deepEqual(expect(await call(url+'/'+connection),200).live,intro.live)
  const eligible=await apply(),over=await apply('31歳'),noConsent=await apply('25歳',false),blocked=await apply()
  await inbound(blocked,'unfollow')
  await worker()
  const withdrawn=await apply(),reviewer=await apply('今年25歳')
  await inbound(reviewer,'message','25〜29歳')
  const held=expect(await call(url+'/age-reviews'),200)
  assert.ok(held.some(r=>r.name==='架空応募者'))
  const changed=await read("UPDATE recruitment_case SET stage='withdrawn' WHERE channel_id=$1 AND applicant_key=$2",[connection,keyed(cfg,'interview:'+connection+':'+withdrawn)])
  assert.equal(changed.rowCount,1)
  const booked=await apply(),cancelled=await apply(),human=await apply(),revoked=await apply()
  await read(`INSERT INTO line_handoff(tenant_id,store_id,channel_id,user_key,until_at)
    SELECT tenant_id,store_id,channel_id,user_key,now()+interval '1 hour' FROM workflow_contact
    WHERE channel_id=$1 AND subject=$2`,[connection,keyed(cfg,'interview:'+connection+':'+human)])
  await read("UPDATE workflow_contact SET notices=false WHERE channel_id=$1 AND subject=$2",[connection,keyed(cfg,'interview:'+connection+':'+revoked)])
  const future=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(Date.now()+4*86400000))
  for(const [who,hour] of [[booked,'18'],[cancelled,'19']]){
    const slot=expect(await post(path+'/interviews/slots',{channel:connection,starts_at:future+'T'+hour+':00:00+09:00',ends_at:future+'T'+hour+':30:00+09:00',instructions:'検証会場',published:true}),201)
    const token=latest(who).text.match(/\?t=([A-Za-z0-9_-]{43})/)?.[1]
    const redeemed=await call('/interview-link/'+connection+'/redeem',{cookie:null,method:'POST',data:{token}})
    expect(redeemed,200)
    const cookie=redeemed.cookie,input={slot:slot.id,name:'架空応募者'}
    const result=await call('/interview/bookings',{cookie,method:'POST',data:input})
    const booking=expect(await finishInterview({pool,cfg,line,base,secret:lineSecret,cookie,result,input}),201)
    if(who===cancelled){
      const cookie=await freshInterviewCookie({pool,cfg,connection,who,request:call})
      const data={action:'cancel',revision:booking.revision}
      const requestId=result.data.id
      await read("UPDATE interview_line_request SET created_at=now()-interval '2 minutes' WHERE id=$1 AND state='confirmed'",[requestId])
      const cancelResult=await call('/interview/bookings/'+booking.id,{cookie,method:'PATCH',data})
      expect(await finishInterview({pool,cfg,line,base,secret:lineSecret,cookie,result:cancelResult,input:data}),200)
    }
    await worker()
  }
  const before=await read('SELECT wait_node,extract(epoch from due_at-now()) AS seconds FROM applicant_enrollment WHERE scenario_id=$1 AND ended_at IS NULL',[first.id])
  assert.ok(before.rowCount>=1)
  assert.equal(before.rows[0].wait_node,'wait')
  assert.ok(Number(before.rows[0].seconds)>86300)
  const count=who=>sent(who).filter(m=>m.text?.startsWith('未予約のご案内')).length
  assert.equal(count(eligible),0)
  // Only the local test DB clock for this scenario is advanced.
  await read("UPDATE applicant_enrollment SET due_at=now()-interval '1 second' WHERE scenario_id=$1 AND ended_at IS NULL",[first.id])
  await worker();await worker();await worker()
  assert.equal(count(eligible),1)
  assert.match(latest(eligible).text,/\/reserve\//)
  for(const who of [over,noConsent,blocked,pending,booked,cancelled,human,revoked,withdrawn,reviewer])assert.equal(count(who),0)
})

test('追加質問6か所：同意→設定順の回答→リンク→任意の確定後質問。既存回答と予約は維持',async()=>{
  const old=expect(await call(url+'/'+connection),200)
  const who='U'+randomBytes(16).toString('hex'),over='U'+randomBytes(16).toString('hex')
  const questions=['greeting','name','name','station','age','thanks','confirm','confirm'].map((after,i)=>({after,text:'追加の質問'+(i+1)}))
  const settings={...intakeTemplate,questions,ageGate:{maxAge:30,holdMessage:'担当者が確認します。'}}
  const save=(settings,revision=old.revision)=>call(url,{method:'PUT',data:{channel:connection,revision,settings}})
  for(const invalid of [[{after:'reminder',text:'不可'}],[{after:'age',text:' '}],[{after:'age',text:'{{name}}'}],Array(10).fill(questions[0])]){
    expect(await save({...settings,questions:invalid}),400)
  }
  const draft=expect(await save(settings),200)
  assert.deepEqual(draft.live,old.live)
  const publish=(revision,protectExisting=false)=>call(url+'/action',{method:'POST',data:{channel:connection,action:'publish',revision,protectExisting,reason:'検証'}})
  const live=expect(await publish(draft.revision),200)
  const doReply=(who,text)=>inbound(who,'message',text)
  const subject=keyed(cfg,'interview:'+connection+':'+who)
  for(const person of [who,over]){
    await inbound(person,'follow')
    await doReply(person,'応募する')
    assert.match(latest(person).text,/追加質問への回答/)
    await doReply(person,'通知ありで応募')
    assert.equal(latest(person).text,'追加の質問1')
    await doReply(person,'あ'.repeat(81));assert.match(latest(person).text,/80文字/)
    await doReply(person,'回答1');assert.match(latest(person).text,/お名前/)
    await doReply(person,'架空例');assert.equal(latest(person).text,'追加の質問2')
    await doReply(person,'回答2');assert.equal(latest(person).text,'追加の質問3')
    await doReply(person,'回答3');assert.match(latest(person).text,/最寄駅/)
    await doReply(person,'架空駅');assert.equal(latest(person).text,'追加の質問4')
    await doReply(person,'回答4');assert.match(latest(person).text,/年齢/)
    await doReply(person,person===over?'31歳':'２５さい')
  }
  assert.equal(latest(over).text,settings.ageGate.holdMessage)
  assert.equal(latest(who).text,'追加の質問5')
  await doReply(who,'回答5')
  assert.match(latest(who).text,/架空例さま[\s\S]+追加の質問6/)
  assert.doesNotMatch(latest(who).text,/https:/)
  const edit=expect(await save({...intakeTemplate},live.revision),200)
  expect(await publish(edit.revision,true),409)
  await doReply(who,'回答6')
  const token=latest(who).text.match(/\?t=([A-Za-z0-9_-]{43})/)?.[1]
  assert.ok(token)
  const count=sent(who).length
  await doReply(who,'追加質問に回答')
  assert.equal(sent(who).length,count)
  const future=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(Date.now()+4*86400000))
  const slot=expect(await call('/stores/'+store+'/interviews/slots',{method:'POST',data:{channel:connection,starts_at:future+'T21:00:00+09:00',ends_at:future+'T21:30:00+09:00',instructions:'検証会場',published:true}}),201)
  const {cookie}=await call('/interview-link/'+connection+'/redeem',{cookie:null,method:'POST',data:{token}})
  const input={slot:slot.id,name:'架空例'}
  const result=await call('/interview/bookings',{cookie,method:'POST',data:input})
  const booking=expect(await finishInterview({pool,cfg,line,base,secret:lineSecret,cookie,result,input}),201)
  await worker()
  assert.equal(latest(who).quickReply.items[0].action.text,'追加質問に回答')
  await doReply(who,'追加質問に回答');assert.equal(latest(who).text,'追加の質問7')
  await doReply(who,'回答7');assert.equal(latest(who).text,'追加の質問8')
  await doReply(who,'回答8');assert.match(latest(who).text,/ご予約は確定/)
  const sentBefore=sent(who).length
  await doReply(who,'追加質問に回答');assert.equal(sent(who).length,sentBefore)
  const responses=expect(await call('/stores/'+store+'/workflows/recruitment/responses'),200)
  const row=responses.find(x=>x.answers.some(a=>a.value==='架空例')&&x.answers.some(a=>a.value==='回答8'))
  assert.deepEqual(row.answers.map(a=>a.value),['回答1','架空例','回答2','回答3','架空駅','回答4','25','回答5','回答6','回答7','回答8'])
  const saved=await read('SELECT answers_box,followup_box FROM workflow_response WHERE subject=$1',[subject])
  assert.equal(saved.rowCount,1)
  assert.doesNotMatch(JSON.stringify(saved.rows),/回答/)
  assert.equal((await read('SELECT status FROM interview_booking WHERE id=$1',[booking.id])).rows[0].status,'confirmed')
  await publish(edit.revision)
  const back='U'+randomBytes(16).toString('hex')
  await inbound(back,'follow');await doReply(back,'応募する');await doReply(back,'通知ありで応募')
  assert.match(latest(back).text,/お名前/)
})

test('分岐の実行・中断復帰・旧版での続行・採用タグ・担当者確認・分析',async()=>{
  const {template}=await import('../public/studio/intake-editor.mjs')
  const {seedApplicantTags}=await import('../dist/applicant-tags.js')
  await read('UPDATE store SET recruitment_tags_enabled=true,recruitment_tags_enabled_at=now() WHERE id=$1',[store])
  await tx(pool,async db=>{await scope(db,tenant,store);await seedApplicantTags(db,tenant,store)})
  const q={...template(0),id:'q_experience',after:'name'}
  q.routes[0].add='experienced'
  q.routes[1].add='beginner';q.routes[1].next='common'
  q.routes[2].next='end'
  const settings={...intakeTemplate,questions:[q,{id:'q_notice',after:'name',mode:'message',text:'確認完了です。'}],
    faqs:[{keys:['送迎','送り'],reply:'送迎は担当者へご相談ください。'}]}
  const view=async()=>expect(await call(url+'/'+connection),200)
  const save=async settings=>call(url,{method:'PUT',data:{channel:connection,revision:(await view()).revision,settings}})
  const publish=async settings=>{
    const draft=expect(await save(settings),200)
    return expect(await call(url+'/action',{method:'POST',data:{channel:connection,action:'publish',reason:'検証',revision:draft.revision,pinRuns:true,protectExisting:true}}),200)
  }
  const bad=structuredClone(settings);bad.questions[0].routes[0].next='q_experience'
  expect(await save(bad),422)
  bad.questions[0].routes[0].next='next';bad.questions[0].routes[0].add='not_a_tag'
  expect(await save(bad),422)
  const live=await publish(settings)
  const message=(w,t)=>inbound(w,'message',t)
  const start=async()=>{
    const w='U'+randomBytes(16).toString('hex')
    await inbound(w,'follow')
    for(const t of ['応募する','通知ありで応募','仮のお名前'])await message(w,t)
    assert.deepEqual(latest(w).quickReply.items.map(x=>x.action.text),q.choices)
    return w
  }
  const experienced=await start(),beginner=await start(),review=await start(),ended=await start(),manual=await start()
  await message(experienced,'送りはありますか？')
  assert.match(latest(experienced).text,/送迎は担当者へ[\s\S]+経験はありますか/)
  await message(experienced,'ガルバで働いてました')
  assert.match(latest(experienced).text,/業種/)
  await message(review,'わからない');await message(review,'どちらかな')
  await message(manual,'相談したい')
  const waiting=expect(await call(url+'/age-reviews'),200).filter(x=>x.review)
  assert.equal(waiting.length,2)
  for(const w of [manual,review])assert.match(latest(w).text,/担当者/)
  await message(ended,'体入だけ')
  const count=sent(ended).length
  await message(ended,'続き');assert.equal(sent(ended).length,count)
  await publish({...intakeTemplate,station:'変更した駅の質問'})
  const who=waiting.find(x=>x.review.includes('2回'))
  expect(await call(url+'/age-reviews/'+who.id+'/resume',{method:'POST',data:{revision:who.revision}}),200)
  await worker()
  assert.equal(latest(review).text,q.text)
  await message(beginner,'初めてです！')
  assert.match(latest(beginner).text,/初めての方には/)
  assert.doesNotMatch(latest(beginner).text,/確認完了/)
  await message(experienced,'架空業種')
  assert.match(latest(experienced).text,/確認完了です。[\s\S]+最寄駅/)
  await message(experienced,'架空駅');await message(experienced,'２５さい')
  assert.match(latest(experienced).text,/\/reserve\//)
  const subject=keyed(cfg,'interview:'+connection+':'+experienced)
  const answer=(await read('SELECT id,answers_box FROM workflow_response WHERE channel_id=$1 AND subject=$2',[connection,subject])).rows[0]
  const data=unseal(cfg,'form-response:'+answer.id,answer.answers_box)
  assert.match(data,/架空業種/);assert.doesNotMatch(data,/送迎|確認完了/)
  const tags=await read("SELECT tag_key FROM applicant_tag_assignment a JOIN applicant_tag_subject s ON s.id=a.subject_id WHERE s.applicant_key=$1 AND a.active",[subject])
  assert(tags.rows.some(x=>x.tag_key==='experienced'))
  const record=await view()
  assert(record.history.some(x=>x.revision===live.live_revision))
  assert(record.metrics.some(x=>x.revision===live.live_revision&&x.route===0&&x.applied===1&&x.visitors===1))
  assert(!JSON.stringify(record.metrics).includes(subject))
  const fresh='U'+randomBytes(16).toString('hex')
  await inbound(fresh,'follow')
  for(const text of ['応募する','通知ありで応募','テスト'])await message(fresh,text)
  assert.equal(latest(fresh).text,'変更した駅の質問')
})
