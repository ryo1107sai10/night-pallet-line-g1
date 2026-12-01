// Isolated synthetic LINE fixtures: exercise the signed webhook for legacy scenarios
// after the new HTTP API creates a pending request. Never used in production.
import assert from 'node:assert/strict'
import {createHmac,randomUUID} from 'node:crypto'
import {tx,scope,route,unseal} from '../../dist/core.js'
import {processChannelEvents} from '../../dist/jobs.js'
import {channel} from '../../dist/line.js'
import {issueInterviewLinkToken} from '../../dist/interview-link.js'
import {deliverService} from '../../dist/service-delivery.js'
export async function finishInterview({pool,cfg,google,line,base,secret,request,cookie,result,input}){
  assert.equal(result.status,202,JSON.stringify(result.data))
  const id=result.data.id
  const connection=cookie.split('=')[1].split('.')[0]
  const {r,who,bot,applicant}=await tx(pool,async db=>{
    const r=await route(db,connection)
    await scope(db,r.tenant_id,r.store_id)
    const c=await channel(db,connection)
    const p=(await db.query('SELECT * FROM interview_line_request WHERE id=$1',[id])).rows[0]
    const contact=(await db.query("SELECT recipient_box FROM workflow_contact WHERE channel_id=$1 AND purpose='recruitment' AND subject=$2",[connection,p.applicant_key])).rows[0]
    const who=unseal(cfg,'workflow-contact:'+connection+':recruitment:'+p.applicant_key,contact.recipient_box)
    return {r,who,bot:c.bot_user_id,applicant:p.applicant_key}
  })
  if(line){
    for(let n=0;n<12;n++){
      const state=await tx(pool,async db=>{await scope(db,r.tenant_id,r.store_id);return (await db.query("SELECT status FROM service_delivery WHERE object_id=$1 AND kind='interview_request'",[id])).rows[0]?.status})
      if(state==='accepted')break
      await deliverService(pool,cfg,line,r)
    }
  }
  const raw=JSON.stringify({destination:bot,events:[{webhookEventId:randomUUID(),type:'postback',timestamp:Date.now(),source:{type:'user',userId:who},postback:{data:'action=interview_request_confirm&request='+id}}]})
  const response=await fetch(base+'/api/v1/webhooks/line/'+connection,{method:'POST',headers:{'Content-Type':'application/json','X-Line-Signature':createHmac('sha256',secret).update(raw).digest('base64')},body:raw})
  assert.equal(response.status,200)
  await processChannelEvents(pool,cfg,r,google)
  return tx(pool,async db=>{
    await scope(db,r.tenant_id,r.store_id)
    const p=(await db.query('SELECT state FROM interview_line_request WHERE id=$1',[id])).rows[0]
    assert.equal(p.state,'confirmed')
    const booking=(await db.query('SELECT b.*,s.starts_at,s.ends_at,s.method,s.instructions FROM interview_booking b JOIN interview_slot s ON s.id=b.slot_id WHERE b.channel_id=$1 AND b.applicant_key=$2 ORDER BY b.updated_at DESC LIMIT 1',[connection,applicant])).rows[0]
    assert.ok(booking)
    return {...result,status:input.action?200:201,data:booking}
  })
}

export async function freshInterviewCookie({pool,cfg,connection,who,request}){
  const link=await tx(pool,async db=>{const r=await route(db,connection);await scope(db,r.tenant_id,r.store_id);return issueInterviewLinkToken(db,cfg,await channel(db,connection),who)})
  const result=await request('/interview-link/'+connection+'/redeem',{method:'POST',data:{token:link.raw},cookie:null})
  assert.equal(result.status,200)
  return result.cookie
}
