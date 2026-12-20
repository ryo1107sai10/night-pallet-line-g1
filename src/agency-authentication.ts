import type pg from 'pg'
import QRCode from 'qrcode'
import {Secret} from 'otpauth'
import {z} from 'zod'
import {factorStep,gate,otp,verifyPassword} from './auth.js'
import {type Config,type DB,Fault,audit,digest,missing,once,opaque,scope,seal,token,tx,unseal,uuid} from './core.js'
import {platformPrincipal,supervisedTenantIds} from './platform.js'

const code=z.string().regex(/^\d{6}$/)
export const factorPath='/master/authenticator/'
export const factorChange=z.strictObject({
  action:z.enum(['issue','revoke','enable','disable']),target:uuid.optional(),
  version:z.string().min(32).max(128),code:code.optional()
}).refine(x=>['issue','revoke'].includes(x.action)===!!x.target)
const link=z.string().max(85).refine(value=>{
  const [tenant,raw,extra]=value.split('.')
  return extra===undefined&&uuid.safeParse(tenant).success&&opaque.safeParse(raw).success
})
export const factorInput=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('start'),link,password:z.string().min(1).max(128)}),
  z.strictObject({action:z.literal('confirm'),link,challenge:opaque,code})
])
const changed=()=>new Fault(409,'AUTH_CHANGED','認証設定が変わりました。一覧を更新してからやり直してください。')
const unavailable=()=>new Fault(400,'FACTOR_UNAVAILABLE','リンクを使用できません。発行者に最新のリンクを確認してください。')
const prefix='agency.factor.'
const mode=(required:boolean)=>required?'mfa':'password'

async function supervisor(db:DB,credential:string|undefined,tenant:string){
  const actor=await platformPrincipal(db,credential)
  if(!(await supervisedTenantIds(db,actor)).includes(tenant))throw missing()
  return actor
}

async function agencyState(db:DB,tenant:string,lock=false){
  const {rows:[company]}=await db.query(`SELECT id,slug,legal_name,agency_master_password_only AS password_only,
    agency_operations_only AS can_disable FROM tenant WHERE id=$1 AND NOT supervisor_only
    AND (agency_operations_only OR EXISTS (SELECT 1 FROM platform_master p WHERE p.agency_id=tenant.id))
    ${lock?'FOR UPDATE':''}`,[tenant])
  if(!company)throw missing()
  const {rows:[binding]}=await db.query(`SELECT staff_id,co_staff_id,third_staff_id,pending_staff_id,
    EXISTS(SELECT 1 FROM agency_master_pair p WHERE p.tenant_id=m.tenant_id) AS handoff
    FROM tenant_master m WHERE tenant_id=$1 ${lock?'FOR UPDATE':''}`,[tenant])
  const ids=[binding?.staff_id,binding?.co_staff_id,binding?.third_staff_id].filter(Boolean)
  const {rows:masters}=await db.query(`SELECT f.id,f.email,(f.mfa_required AND NOT $3) AS required,
     s.link_id,s.expires_at,s.purpose,(s.verified_step IS NOT NULL) AS ready
    FROM staff f LEFT JOIN master_factor_setup s ON s.staff_id=f.id AND s.tenant_id=f.tenant_id
      AND s.attempts<6 AND s.expires_at>clock_timestamp()
    WHERE f.tenant_id=$1 AND f.id=ANY($2::uuid[]) AND f.role='admin' AND NOT f.platform_actor
      AND f.disabled_at IS NULL AND f.password_hash IS NOT NULL ORDER BY f.id ${lock?'FOR UPDATE OF f':''}`,
    [tenant,ids,company.password_only])
  const blocked=!masters.length||ids.length!==masters.length||!!binding?.pending_staff_id||!!binding?.handoff
  const {rows:history}=await db.query(`SELECT a.id,a.occurred_at AS at,a.operation,a.details->>'operator' AS operator,
       a.details->>'before' AS before,a.details->>'after' AS after,f.email
    FROM audit a LEFT JOIN staff f ON f.id=a.object_id AND f.tenant_id=a.tenant_id
    WHERE a.tenant_id=$1 AND a.operation LIKE 'agency.factor.%' ORDER BY a.id DESC LIMIT 30`,[tenant])
  const version=digest(JSON.stringify([company,masters,blocked,history[0]?.id]))
  return {company,masters,blocked,version,history}
}

export async function factorOverview(db:DB,credential:string|undefined,tenant:string){
  await supervisor(db,credential,tenant)
  await scope(db,tenant,undefined,true)
  return agencyState(db,tenant)
}

async function expireCredentials(db:DB,tenant:string,ids:string[]){
  for(const table of ['master_factor_setup','master_password_reset','staff_session']){
    await db.query('DELETE FROM '+table+' WHERE tenant_id=$1 AND staff_id=ANY($2::uuid[])',[tenant,ids])
  }
}

export async function changeFactor(pool:pg.Pool,cfg:Config,credential:string|undefined,tenant:string,
 input:z.infer<typeof factorChange>,key:string){
  const {action,version,target}=input
  if(input.code)await gate(pool,cfg,'platform-factor:'+credential,8)
  return tx(pool,async db=>{
    const actor=await supervisor(db,credential,tenant)
    const {rows:[operator]}=await db.query('SELECT display_name FROM platform_master WHERE staff_id=$1',[actor.id])
    let output:{link?:string;expires_at?:Date;email?:string;done:boolean}|undefined
    await once(db,cfg,actor,'platform.factor',key,{action,tenant,version,target:target??null},async()=>{
      await scope(db,tenant,undefined,true)
      await db.query("SELECT set_config('night.platform_principal',$1,true)",[actor.id])
      const state=await agencyState(db,tenant,true)
      if(state.version!==version)throw changed()
      if(state.blocked&&action!=='revoke')throw new Fault(409,'AUTH_PENDING','先にマスターの招待・引き継ぎを完了してください。')
      const member=state.masters.find(m=>m.id===target)
      if(target&&!member)throw missing()
      const ids=state.masters.map(m=>m.id)
      const pending=state.masters.filter(m=>!m.required)
      const before=member?mode(member.required):pending.length===ids.length?'password':pending.length?'mixed':'mfa'
      const record=(event:string,after=before)=>audit(db,tenant,null,null,prefix+event,target??tenant,null,
        {operator:operator.display_name,before,after})
      // A fresh supervisor code is required for changes to live authentication.
      if(action==='disable'||action==='enable'||(action==='issue'&&member.required)){
        await scope(db,actor.tenant_id,undefined,true)
        const {rows:[auth]}=await db.query('SELECT totp_secret FROM staff WHERE id=$1',[actor.id])
        const step=input.code?factorStep(unseal(cfg,'totp:'+actor.id,auth.totp_secret),input.code):null
        if(step===null||!(await db.query('UPDATE staff SET last_totp_step=$2 WHERE id=$1 AND last_totp_step<$2',[actor.id,step])).rowCount)
          throw new Fault(400,'SUPERVISOR_CODE','監督者ご本人の認証アプリで、未使用の新しい6桁を入力してください。')
        await scope(db,tenant,undefined,true)
      }
      output={done:true}
      if(action==='issue'){
        const {rows:[rate]}=await db.query(`SELECT count(*)::int AS count FROM audit WHERE tenant_id=$1 AND object_id=$2
          AND operation IN ('agency.factor.issue','agency.factor.replace_link') AND occurred_at>now()-interval '1 hour'`,[tenant,target])
        if(rate.count>=5)throw new Fault(429,'FACTOR_RATE','同じ担当者への発行は1時間に5回までです。')
        const raw=token()
        await db.query('DELETE FROM master_factor_setup WHERE tenant_id=$1 AND staff_id=$2',[tenant,target])
        const {rows:[created]}=await db.query(`INSERT INTO master_factor_setup(tenant_id,staff_id,purpose,token_hash,expires_at)
           VALUES($1,$2,$3,$4,statement_timestamp()+interval '24 hours') RETURNING expires_at`,
           [tenant,target,member.required?'replace':'enable',digest(raw)])
        output={...output,link:cfg.origin+factorPath+'#'+tenant+'.'+raw,email:member.email,expires_at:created.expires_at}
        await record(member.required?'replace_link':'issue')
      }else if(action==='revoke'){
        if(!member.link_id)throw changed()
        await db.query('DELETE FROM master_factor_setup WHERE tenant_id=$1 AND staff_id=$2',[tenant,target])
        await record('revoke')
      }else{
        if(action==='enable'){
          if(!pending.length&&!state.company.password_only)throw changed()
          if(pending.some(m=>!m.ready||m.purpose!=='enable'))
            throw new Fault(409,'NOT_READY','マスター全員の認証アプリ登録を完了してください。')
          const result=await db.query(`UPDATE staff f SET mfa_required=true,totp_secret=s.secret,last_totp_step=s.verified_step
            FROM master_factor_setup s WHERE f.tenant_id=$1 AND s.tenant_id=f.tenant_id AND s.staff_id=f.id
            AND f.id=ANY($2::uuid[]) AND s.purpose='enable' AND s.verified_step IS NOT NULL AND s.expires_at>clock_timestamp()`,
            [tenant,pending.map(m=>m.id)])
          if(result.rowCount!==pending.length)throw changed()
        }else if(!state.company.can_disable||state.company.password_only)throw changed()
        await db.query('UPDATE tenant SET agency_master_password_only=$2 WHERE id=$1',[tenant,action==='disable'])
        await expireCredentials(db,tenant,ids)
        await record(action,mode(action==='enable'))
      }
      await scope(db,actor.tenant_id,undefined,true)
      return {done:true} // do not retain the bearer link for replay
    })
    if(!output)throw changed()
    return output
  })
}

export async function registerFactor(pool:pg.Pool,cfg:Config,input:z.infer<typeof factorInput>,ip:string){
  const [tenant,raw]=input.link.split('.')
  await gate(pool,cfg,'factor-setup-ip:'+ip,30)
  await gate(pool,cfg,'factor-setup:'+raw,10)
  const result=await tx(pool,async db=>{
    await scope(db,tenant,undefined,true)
    const {rows:[company]}=await db.query('SELECT agency_master_password_only,slug FROM tenant WHERE id=$1 AND NOT supervisor_only FOR SHARE',[tenant])
    if(!company)throw unavailable()
    const {rows:[row]}=await db.query(`SELECT s.*,f.password_hash,f.email,f.mfa_required
      FROM master_factor_setup s JOIN staff f ON f.tenant_id=s.tenant_id AND f.id=s.staff_id
      JOIN tenant_master m ON m.tenant_id=s.tenant_id AND s.staff_id IN (m.staff_id,m.co_staff_id,m.third_staff_id)
      WHERE s.tenant_id=$1 AND s.token_hash=$2 AND s.expires_at>clock_timestamp() AND s.attempts<6
        AND f.disabled_at IS NULL AND f.password_hash IS NOT NULL AND NOT f.platform_actor AND f.role='admin'
      FOR UPDATE OF f,s`,[tenant,digest(raw)])
    if(!row||(row.purpose==='replace')!==(row.mfa_required&&!company.agency_master_password_only))throw unavailable()
    const id=row.staff_id
    const fail=async()=>{
      await db.query(`UPDATE master_factor_setup SET attempts=attempts+1 WHERE tenant_id=$1 AND staff_id=$2`,[tenant,id])
      return null
    }
    if(input.action==='start'){
      if(!await verifyPassword(input.password,row.password_hash))return fail()
      const secret=new Secret({size:20}).base32,challenge=token()
      const saved=await db.query(`UPDATE master_factor_setup SET secret=$3,challenge_hash=$4,
        verify_until=least(expires_at,clock_timestamp()+interval '10 minutes')
        WHERE tenant_id=$1 AND staff_id=$2 AND expires_at>clock_timestamp() RETURNING verify_until`,
        [tenant,id,seal(cfg,'totp:'+id,secret),digest(challenge)])
      if(!saved.rowCount)throw unavailable()
      const qr=await QRCode.toDataURL(otp(secret,company.slug+' '+row.email).toString(),{width:260,margin:3})
      return {qr,setup_key:secret,challenge,expires_at:saved.rows[0].verify_until,login_id:company.slug}
    }
    if(!row.secret||row.challenge_hash!==digest(input.challenge)||row.verify_until<=new Date())throw unavailable()
    const step=factorStep(unseal(cfg,'totp:'+id,row.secret),input.code)
    if(step===null)return fail()
    const done=await db.query(`UPDATE master_factor_setup SET token_hash=NULL,challenge_hash=NULL,verify_until=NULL,
      verified_step=$3 WHERE tenant_id=$1 AND staff_id=$2 AND verify_until>clock_timestamp() AND purpose='enable'`,[tenant,id,step])
    const replaced=row.purpose==='replace'
    if(replaced){
      if(!(await db.query('DELETE FROM master_factor_setup WHERE tenant_id=$1 AND staff_id=$2 AND verify_until>clock_timestamp()',[tenant,id])).rowCount)throw unavailable()
      await db.query('UPDATE staff SET totp_secret=$2,last_totp_step=$3 WHERE id=$1',[id,row.secret,step])
      await expireCredentials(db,tenant,[id])
    }else if(!done.rowCount)throw unavailable()
    await audit(db,tenant,null,id,prefix+(replaced?'replaced':'ready'),id,null,{operator:'本人',before:mode(replaced),after:mode(replaced)})
    return {done:true,replaced}
  })
  if(!result)throw new Fault(400,'FACTOR_INVALID',input.action==='start'?'現在のパスワードをご確認ください。':'新しく登録した認証アプリの6桁をご確認ください。')
  return result
}
