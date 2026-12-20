import type pg from 'pg'
import {z} from 'zod'
import {factorStep,gate,hashPassword,password,verifyPassword} from './auth.js'
import {type Config,type DB,Fault,audit,digest,email,missing,once,opaque,scope,slug,token,tx,unseal,uuid} from './core.js'
import {platformPrincipal,supervisedTenantIds} from './platform.js'

export const masterPasswordResetPath='/master/recovery/'
export const resetTarget=z.strictObject({tenant:slug,address:email})
const recoveryCredential=z.string().refine(value=>{
  const [tenant,raw,extra]=value.split('.')
  return extra===undefined&&uuid.safeParse(tenant).success&&opaque.safeParse(raw).success
})
export const resetPolicyInput=z.strictObject({recovery:recoveryCredential})
export const resetCompletion=z.strictObject({recovery:recoveryCredential,password,code:z.string().regex(/^\d{6}$/).optional()})
const invalid=()=>new Fault(400,'RECOVERY_UNAVAILABLE','最新の再設定リンクを使い、以前と異なるパスワードを入力してください。認証コードが必要な場合は最新のコードをご確認ください。')

// Only current, activated masters can be selected. Never trust a client-supplied address or URL.
async function lockMaster(db:DB,tenant:string,filter:{id:string}|{address:string}){
  const {rows:[staff]}=await db.query<{id:string;email:string}>(`SELECT f.id,f.email FROM tenant_master m
    JOIN staff f ON m.tenant_id=f.tenant_id AND f.id IN (m.staff_id,m.co_staff_id,m.third_staff_id) JOIN tenant t ON t.id=m.tenant_id
    WHERE m.tenant_id=$1 AND ${'id' in filter?'f.id':'f.email'}=$2 AND f.role='admin' AND NOT f.platform_actor AND NOT t.supervisor_only
      AND f.password_hash IS NOT NULL AND f.totp_secret IS NOT NULL AND f.disabled_at IS NULL
      AND (t.agency_operations_only OR EXISTS(SELECT 1 FROM platform_master p WHERE p.agency_id=t.id))
    FOR UPDATE OF f ${'id' in filter?'FOR SHARE OF m':''}`,[tenant,'id' in filter?filter.id:filter.address])
  if(!staff)throw missing()
  return staff
}

async function issueLink(db:DB,cfg:Config,tenant:string,staff:{id:string;email:string},validFor:'30 minutes'|'24 hours'){
  const raw=token()
  // Replacing the previous hash and auditing issuance are one transaction.
  await db.query('DELETE FROM master_password_reset WHERE tenant_id=$1 AND staff_id=$2',[tenant,staff.id])
  const {rows:[row]}=await db.query<{link_id:string;expires_at:Date;at:Date}>(`INSERT INTO master_password_reset(tenant_id,staff_id,token_hash,expires_at)
    VALUES($1,$2,$3,statement_timestamp()+$4::interval) RETURNING link_id,expires_at,statement_timestamp() AS at`,[tenant,staff.id,digest(raw),validFor])
  await audit(db,tenant,null,null,'auth.master_recovery.issued',staff.id,null,{expires_at:row.expires_at})
  return {...row,email:staff.email,url:cfg.origin+masterPasswordResetPath+'#'+tenant+'.'+raw}
}

// Restricted, out-of-band operator tool. Never return this result from an API.
export async function prepareMasterPasswordReset(pool:pg.Pool,cfg:Config,input:z.infer<typeof resetTarget>){
  const data=resetTarget.parse(input)
  return tx(pool,async db=>{
    const {rows:[directory]}=await db.query<{tenant_id:string}>('SELECT tenant_id FROM tenant_route WHERE lower(slug)=lower($1)',[data.tenant])
    if(!directory)throw missing()
    const tenant=directory.tenant_id
    await scope(db,tenant,undefined,true)
    return issueLink(db,cfg,tenant,await lockMaster(db,tenant,{address:data.address}),'30 minutes')
  })
}

export const resetAction=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('issue'),target:uuid,previous:uuid.nullable()}),
  z.strictObject({action:z.literal('revoke'),target:uuid,previous:uuid}),
])

// Never persist the bearer URL in operation results or hand it back on a replay.
// A fresh action must identify the exact link the supervisor saw, including "none".
export async function manageMasterReset(db:DB,cfg:Config,credential:string|undefined,tenant:string,
  input:z.infer<typeof resetAction>,key:string){
  const principal=await platformPrincipal(db,credential)
  if(!(await supervisedTenantIds(db,principal)).includes(tenant))throw missing()
  const {target,action,previous}=input
  let output:Awaited<ReturnType<typeof issueLink>>|{revoked:true;at:Date}|undefined
  await once(db,cfg,principal,'platform.master_recovery',key,{tenant,...input},async()=>{
    await scope(db,tenant,undefined,true)
    await db.query("SELECT set_config('night.platform_principal',$1,true)",[principal.id])
    const staff=await lockMaster(db,tenant,{id:target})
    const {rows:[active]}=await db.query<{link_id:string}>(`SELECT link_id FROM master_password_reset
      WHERE tenant_id=$1 AND staff_id=$2 AND attempts<6 AND expires_at>clock_timestamp() FOR UPDATE`,[tenant,target])
    if((active?.link_id??null)!==previous){
      throw new Fault(409,'RECOVERY_CHANGED','リンクの状態が変わりました。「担当者・進捗を更新」で確認してください。')
    }
    if(action==='revoke'){
      const {rows:[row]}=await db.query<{at:Date}>(`DELETE FROM master_password_reset
        WHERE tenant_id=$1 AND staff_id=$2 AND link_id=$3 RETURNING statement_timestamp() AS at`,[tenant,target,previous])
      await audit(db,tenant,null,null,'auth.master_recovery.revoked',target)
      output={revoked:true,at:row.at}
    }else{
      const {rows:[rate]}=await db.query<{count:number}>(`SELECT count(*)::int AS count FROM audit
        WHERE tenant_id=$1 AND object_id=$2 AND operation='auth.master_recovery.issued'
        AND occurred_at>clock_timestamp()-interval '1 hour'`,[tenant,target])
      if(rate.count>=5)throw new Fault(429,'RECOVERY_RATE','1時間に5回まで発行できます。時間をおいて再度お試しください。')
      output=await issueLink(db,cfg,tenant,staff,'24 hours')
    }
    await scope(db,principal.tenant_id,undefined,true)
    return {processed:true}
  })
  if(!output)throw new Fault(409,'RECOVERY_PROCESSED','この操作は処理済みです。「担当者・進捗を更新」で履歴を確認してください。')
  return output
}

// Resolve the factor requirement from a valid, unconsumed reset link, without revealing account data.
export async function readMasterPasswordResetPolicy(pool:pg.Pool,cfg:Config,recovery:string,ip:string){
  await gate(pool,cfg,'master-recovery-policy-ip:'+ip,25)
  await gate(pool,cfg,'master-recovery-policy-token:'+recovery,10)
  const [tenant,raw]=recovery.split('.')
  return tx(pool,async db=>{
    await scope(db,tenant,undefined,true)
    const {rows:[row]}=await db.query<{mfa_required:boolean}>(`SELECT (f.mfa_required AND NOT t.agency_master_password_only) AS mfa_required
      FROM master_password_reset r JOIN tenant_master m ON m.tenant_id=r.tenant_id AND r.staff_id IN (m.staff_id,m.co_staff_id,m.third_staff_id)
      JOIN staff f ON (f.tenant_id,f.id)=(r.tenant_id,r.staff_id) JOIN tenant t ON t.id=r.tenant_id
      WHERE r.tenant_id=$1 AND r.token_hash=$2 AND r.expires_at>clock_timestamp() AND r.attempts<6
        AND f.role='admin' AND NOT f.platform_actor AND NOT t.supervisor_only AND f.password_hash IS NOT NULL
        AND f.disabled_at IS NULL AND (t.agency_operations_only OR EXISTS(SELECT 1 FROM platform_master p WHERE p.agency_id=t.id))`,[tenant,digest(raw)])
    if(!row)throw invalid()
    return row
  })
}

export async function completeMasterPasswordReset(pool:pg.Pool,cfg:Config,data:z.infer<typeof resetCompletion>,ip:string){
  await gate(pool,cfg,'master-recovery-ip:'+ip,20)
  await gate(pool,cfg,'master-recovery-token:'+data.recovery,6)
  const [tenant,raw]=data.recovery.split('.'),hash=digest(raw)
  const result=await tx(pool,async db=>{
    await scope(db,tenant,undefined,true)
    const {rows:[staff]}=await db.query<{id:string;totp_secret:string;last_totp_step:string;password_hash:string;mfa_required:boolean}>(`SELECT f.id,f.totp_secret,f.last_totp_step,f.password_hash,(f.mfa_required AND NOT t.agency_master_password_only) AS mfa_required
      FROM master_password_reset r JOIN tenant_master m ON m.tenant_id=r.tenant_id AND r.staff_id IN (m.staff_id,m.co_staff_id,m.third_staff_id)
      JOIN staff f ON (f.tenant_id,f.id)=(r.tenant_id,r.staff_id) JOIN tenant t ON t.id=r.tenant_id
      WHERE r.tenant_id=$1 AND r.token_hash=$2 AND r.expires_at>clock_timestamp() AND r.attempts<6
        AND f.role='admin' AND NOT f.platform_actor AND NOT t.supervisor_only AND f.password_hash IS NOT NULL
        AND f.disabled_at IS NULL AND (t.agency_operations_only OR EXISTS(SELECT 1 FROM platform_master p WHERE p.agency_id=t.id))
      FOR UPDATE OF f,r`,[tenant,hash])
    if(!staff)return false
    const step=staff.mfa_required&&data.code?factorStep(unseal(cfg,'totp:'+staff.id,staff.totp_secret),data.code):null
    if((staff.mfa_required&&(step===null||step<=Number(staff.last_totp_step)))||await verifyPassword(data.password,staff.password_hash)){
      await db.query('UPDATE master_password_reset SET attempts=attempts+1 WHERE token_hash=$1',[hash])
      return false
    }
    if(!(await db.query('DELETE FROM master_password_reset WHERE token_hash=$1 AND expires_at>clock_timestamp() RETURNING staff_id',[hash])).rowCount)return false
    await db.query('UPDATE staff SET password_hash=$2,last_totp_step=COALESCE($3::bigint,last_totp_step) WHERE id=$1',[staff.id,await hashPassword(data.password),step])
    await db.query('DELETE FROM master_factor_setup WHERE tenant_id=$1 AND staff_id=$2',[tenant,staff.id])
    const revoked=await db.query('DELETE FROM staff_session WHERE staff_id=$1',[staff.id])
    await audit(db,tenant,null,staff.id,'auth.master_recovery.completed',staff.id,null,{sessions_revoked:revoked.rowCount})
    return true
  })
  if(!result)throw invalid()
  return {completed:true}
}
