import {randomInt} from 'node:crypto'
import {type Actor,type Config,type DB,audit,digest,Fault,keyed,newId,seal,token,uuid} from './core.js'
import type {Channel} from './line.js'

// A probe is scoped to one staff-authorized channel revision. Never put the PIN,
// original LINE ID, postback token or text in operator logs or diagnostic history.
const hashCode=(cfg:Config,code:string)=>keyed(cfg,'connection-code:'+code)
export const probeReceipt=(cfg:Config,id:string)=>'npl.receipt.'+id+'.'+keyed(cfg,'connection-receipt:'+id)
const stopped=async(db:DB,c:Channel)=>(await db.query(`SELECT 1 FROM store s JOIN tenant n ON n.id=s.tenant_id
  WHERE s.id=$1 AND NOT s.stopped AND NOT n.stopped`,[c.store_id])).rowCount!==1||c.stopped

// Caller holds lockDispatch. Existing setup checks still apply, including ownership.
export async function issueProbe(db:DB,cfg:Config,c:Channel,actor:Actor,device:'phone'|'desktop',purpose:string){
  if(!cfg.external||c.module_channel_id||c.disconnected_at||!c.basic_id||!/^@[\w.-]{1,40}$/.test(c.basic_id)
    ||(c.purpose!=='shared'&&purpose!==c.purpose))throw new Fault(409,'PROBE_NOT_READY','公式LINEのIDとテスト用途を確認してください。')
  if(await stopped(db,c))throw new Fault(409,'DELIVERY_STOPPED','配信停止中です。停止理由を管理者に確認してください。')
  const args=[c.id,c.generation]
  const {rows:[limits]}=await db.query(`SELECT count(*)::int AS issued,
    bool_or(expires_at>now() AND failure IS NULL AND completed_at IS NULL AND revision=$3 AND
      (actor_id<>$4 OR received_at IS NOT NULL)) AS pending
    FROM line_probe WHERE channel_id=$1 AND generation=$2 AND issued_at>now()-interval '15 minutes'`,[...args,c.revision,actor.id])
  if(limits.pending)throw new Fault(409,'PROBE_PENDING','進行中のテストがあります。進捗を更新し、完了か期限切れまでお待ちください。')
  if(limits.issued>=6)throw new Fault(429,'PROBE_LIMIT','発行回数の上限です。15分ほど待ってからお試しください。')
  await db.query(`UPDATE line_probe SET failure='replaced' WHERE channel_id=$1 AND generation=$2
    AND completed_at IS NULL AND failure IS NULL AND expires_at>now() AND received_at IS NULL`,args)
  const id=newId()
  for(let i=0;i<8;i++){
    const code=device==='phone'?'E-'+token():String(randomInt(100000,1000000))
    const {rows:[row]}=await db.query(`INSERT INTO line_probe(id,tenant_id,store_id,channel_id,generation,revision,
      actor_id,purpose,device,code_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()+interval '5 minutes')
      ON CONFLICT(code_hash) DO NOTHING RETURNING expires_at`,
      [id,c.tenant_id,c.store_id,c.id,c.generation,c.revision,actor.id,purpose,device,hashCode(cfg,code)])
    if(!row)continue
    await audit(db,c.tenant_id,c.store_id,actor.id,'line.probe_started',id,null,{device,purpose,channel:c.id})
    return {id,expires_at:row.expires_at,basic_id:c.basic_id,text:(device==='phone'?'接続テスト ':'テスト ')+code}
  }
  throw new Fault(503,'PROBE_BUSY','番号を発行できません。少し待ってもう一度お試しください。')
}

export async function probeProgress(db:DB,c:Channel){
  const {rows:[row]}=await db.query(`SELECT p.id,p.revision,p.device,p.expires_at,p.received_at,p.completed_at,p.completed_revision,
      cardinality(p.failed_events) AS mistakes,j.status,
      CASE WHEN p.completed_at IS NULL AND p.revision<>$3 THEN 'changed' ELSE p.failure END AS failure
    FROM line_probe p LEFT JOIN test_send j ON j.id=p.id
    WHERE p.channel_id=$1 AND p.generation=$2 ORDER BY p.issued_at DESC LIMIT 1`,[c.id,c.generation,c.revision])
  return row??null
}

// Only signed direct messages reach here. The code message is the inbound proof.
// Keep it away from the applicant inbox, workflow triggers and appointment handlers.
export async function takeProbe(db:DB,cfg:Config,c:Channel,user:string,key:string,code:string,eventId:string,when:Date){
  const {rows:[p]}=await db.query(`SELECT * FROM line_probe WHERE channel_id=$1 AND generation=$2 AND revision=$3
    AND received_at IS NULL AND failure IS NULL AND expires_at>clock_timestamp()
    AND $4 BETWEEN date_trunc('milliseconds',issued_at) AND expires_at
    AND NOT ($5=ANY(failed_events)) ORDER BY issued_at DESC LIMIT 1 FOR UPDATE`,
    [c.id,c.generation,c.revision,when,eventId])
  if(!p||p.device!==(code.startsWith('E-')?'phone':'desktop'))return false
  if(p.code_hash!==hashCode(cfg,code)){
    await db.query(`UPDATE line_probe SET failed_events=array_append(failed_events,$2),
      failure=CASE WHEN cardinality(failed_events)>=4 THEN 'attempts' END WHERE id=$1`,[p.id,eventId])
    return false
  }
  if(await stopped(db,c))return false
  const hash=digest(token())
  await db.query(`INSERT INTO tester(id,tenant_id,store_id,channel_id,generation,purpose,code_hash,expires_at,verified_at,user_key,recipient)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,now(),$9,$10)`,
    [p.id,c.tenant_id,c.store_id,c.id,c.generation,p.purpose,hash,p.expires_at,key,seal(cfg,'tester:'+hash,user)])
  await db.query(`UPDATE line_probe SET received_event=$2,received_at=clock_timestamp() WHERE id=$1`,[p.id,eventId])
  await db.query(`INSERT INTO test_send(id,tenant_id,store_id,channel_id,tester_id,actor_id,operation_key,generation)
    VALUES($1,$2,$3,$4,$1,$5,$6,$7)`,[p.id,c.tenant_id,c.store_id,c.id,p.actor_id,newId(),c.generation])
  return true
}

export async function acknowledgeProbe(db:DB,cfg:Config,c:Channel,key:string,data:string,when:Date){
  const id=data.split('.')[2]
  if(!uuid.safeParse(id).success||data!==probeReceipt(cfg,id))return
  const {rowCount}=await db.query(`UPDATE line_probe p SET receipt_at=clock_timestamp()
    FROM tester t,test_send j WHERE p.id=$1 AND p.channel_id=$2 AND p.generation=$3 AND p.revision=$4
    AND t.id=p.id AND t.user_key=$5 AND j.id=p.id AND j.tester_id=t.id
    AND j.status IN ('accepted','submitting','unknown') AND j.attempt>0
    AND $6 BETWEEN date_trunc('milliseconds',p.received_at) AND p.expires_at
    AND p.failure IS NULL AND p.receipt_at IS NULL AND p.expires_at>clock_timestamp()`,
    [id,c.id,c.generation,c.revision,key,when])
  if(rowCount)await finishProbe(db,c,id)
}

// A fast tap can precede the push HTTP response. Both paths use the dispatch
// lock and the same idempotent join. Neither a tap nor HTTP 200 alone is enough.
export async function finishProbe(db:DB,c:Channel,id:string){
  const {rows:[p]}=await db.query(`SELECT p.* FROM line_probe p JOIN test_send j ON j.id=p.id
    JOIN staff f ON f.id=p.actor_id WHERE p.id=$1 AND p.channel_id=$2 AND p.generation=$3 AND p.revision=$4
    AND p.receipt_at IS NOT NULL AND p.completed_at IS NULL AND p.failure IS NULL
    AND j.status='accepted' AND j.tester_id=p.id AND j.actor_id=p.actor_id AND f.disabled_at IS NULL
    AND (f.role='admin' OR (f.role='manager' AND f.agency_staff AND EXISTS(
      SELECT 1 FROM store_grant g WHERE g.store_id=p.store_id AND g.staff_id=f.id))) FOR UPDATE OF p`,
    [id,c.id,c.generation,c.revision])
  if(!p||c.disconnected_at||await stopped(db,c))return
  const {rows:[saved]}=await db.query(`UPDATE channel SET checks=checks||'{"non_developer":true,"delivery_confirmed":true}'::jsonb,
    revision=revision+CASE WHEN checks @> '{"non_developer":true,"delivery_confirmed":true}' THEN 0 ELSE 1 END
    WHERE id=$1 AND generation=$2 AND revision=$3 AND NOT stopped AND disconnected_at IS NULL RETURNING revision`,[c.id,c.generation,c.revision])
  if(!saved)return
  await db.query('UPDATE line_probe SET completed_at=clock_timestamp(),completed_revision=$2 WHERE id=$1',[id,saved.revision])
  await audit(db,c.tenant_id,c.store_id,p.actor_id,'line.probe_confirmed',id,null,{channel:c.id,generation:c.generation,method:'recipient_attestation'})
}
