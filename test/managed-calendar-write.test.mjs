import assert from 'node:assert/strict'
import {test} from 'node:test'
import {InterviewGoogle} from '../dist/interview-availability.js'

for(const [kind,calendar] of [['店舗専用','store-calendar@group.calendar.google.com'],['メイン','store-owner@example.test']]){
test(kind+'カレンダーの共有連携は権限確認・登録・変更・取消を短期権限で実行する',async()=>{
  const account='calendar-reader@project.iam.gserviceaccount.com'
  const id='night1234abcd'
  const range={starts_at:new Date('2030-04-05T09:00:00Z'),ends_at:new Date('2030-04-05T09:30:00Z')}
  const issued=[],calls=[]
  let role='freeBusyReader',exists=false,expectedSummary='Night PRO LINE 面談'
  const google=new InterviewGoogle({origin:'https://example.test'},undefined,async(url,options)=>{
    const parsed=new URL(url)
    if(parsed.hostname==='metadata.google.internal')return Response.json({access_token:'runtime'})
    if(parsed.hostname==='iamcredentials.googleapis.com'){
      const {scope,lifetime}=JSON.parse(options.body);assert.equal(lifetime,'900s');issued.push(scope[0]);return Response.json({accessToken:scope[0],expireTime:new Date(Date.now()+900000).toISOString()})
    }
    if(parsed.pathname.endsWith('/acl/'+encodeURIComponent('user:'+account))){
      assert.equal(options.headers.Authorization,'Bearer https://www.googleapis.com/auth/calendar.acls.readonly')
      return Response.json({role,scope:{type:'user',value:account}})
    }
    assert.ok(parsed.pathname.includes('/calendars/'+encodeURIComponent(calendar)+'/events'))
    assert.equal(options.headers.Authorization,'Bearer https://www.googleapis.com/auth/calendar.events')
    assert.equal(parsed.searchParams.get('sendUpdates'),'none')
    if(options.method==='DELETE'){exists=false;calls.push('DELETE');return new Response(null,{status:204})}
    const data=JSON.parse(options.body)
    assert.equal(data.summary,expectedSummary);assert.equal(data.visibility,'private');assert.equal(data.start.dateTime,range.starts_at.toISOString());assert.equal(data.end.dateTime,range.ends_at.toISOString())
    assert.deepEqual(Object.keys(data).sort(),(options.method==='POST'?['id','summary','visibility','start','end']:['summary','visibility','start','end']).sort())
    calls.push(options.method)
    if(options.method==='PATCH'&&!exists)return new Response(null,{status:404})
    if(options.method==='POST'){assert.equal(data.id,id);exists=true}
    return Response.json(data)
  },[],account)
  assert.equal(await google.managedWriterGranted(calendar),false)
  role='writer';assert.equal(await google.managedWriterGranted(calendar),true)
  await google.managedUpdateEvent(calendar,id,range)
  expectedSummary='【面接予約】(仮名)';await google.managedUpdateEvent(calendar,id,range,expectedSummary)
  await google.managedUpdateEvent(calendar,id,null)
  assert.equal(exists,false)
  assert.deepEqual(issued,['https://www.googleapis.com/auth/calendar.acls.readonly','https://www.googleapis.com/auth/calendar.events'])
  assert.deepEqual(calls,['PATCH','POST','PATCH','DELETE'])
})
}

test('本番共有方式のGoogle認証は一覧と空き時間の参照だけを許可し、個人OAuthの予定編集を要求しない',()=>{
  const account='store-calendar@project.iam.gserviceaccount.com'
  const google=new InterviewGoogle({origin:'https://example.test'},{clientId:'test-client',secret:'test-secret'},fetch,[],account,false)
  const scopes=(write,discover)=>new URL(google.authorization('store','state','verifier',write,discover)).searchParams
  const list=scopes(false,true)
  assert.equal(list.get('scope'),'https://www.googleapis.com/auth/calendar.calendarlist.readonly')
  assert.equal(list.get('access_type'),'online')
  assert.equal(list.get('code_challenge_method'),'S256')
  assert.equal(scopes(false,false).get('scope'),'https://www.googleapis.com/auth/calendar.events.freebusy')
  assert.throws(()=>scopes(true,false),{code:'GOOGLE_SHARED_WRITE_REQUIRED'})
  assert.ok(google.canManageLink('store'))
})
