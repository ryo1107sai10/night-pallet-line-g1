import {randomBytes} from 'node:crypto'
import {z} from 'zod'
import {directoryStores} from './store-archive.js'
import {createInvite} from './auth.js'
import {audit,conflict,email,Fault,missing,newId,once,scope,slug,text,uuid,type Actor,type Config,type DB} from './core.js'
import {lockDispatch} from './dispatch-lock.js'
import {authenticatePlatformWorkspace,enterPlatformTenant,inviteAgencyMaster,platformPrincipal,promoteAgencyMaster,supervisedTenantIds} from './platform.js'
import {storeTemplate} from './registration.js'

export const agencyRegistrationInput=z.strictObject({
  legal_name:text(120),slug:slug.transform(value=>value.toLowerCase()).optional(),
  email,store_name:text(100).optional(),password_only:z.boolean().default(false),
})
export const directoryInviteInput=z.strictObject({
  email,role:z.enum(['master','manager','recruiter']),stores:z.array(uuid).max(100).default([]),
}).superRefine((input,ctx)=>{
  if(input.role==='master'&&input.stores.length||input.role!=='master'&&(!input.stores.length||new Set(input.stores).size!==input.stores.length))ctx.addIssue({code:'custom',path:['stores'],message:'担当店舗を重複なく選択してください。'})
})
const invitation=(cfg:Config,invite:{id:string;invite_code:string;expires_at:Date},address:string,role:string,approval:boolean)=>({
  id:invite.id,email:address,role,expires_at:invite.expires_at,url:cfg.origin+'/master/enrollment/#'+invite.invite_code,requires_approval:approval,
})
const duplicateSlug=()=>new Fault(409,'AGENCY_ID_TAKEN','この法人IDは既に使用されています。別の法人IDを指定してください。')

export async function createAgencyRegistration(db:DB,cfg:Config,principal:Actor,input:z.infer<typeof agencyRegistrationInput>,key:string){
  await supervisedTenantIds(db,principal)
  return once(db,cfg,principal,'platform.agency.create',key,input,async()=>{
    const tenant=newId(),store=input.store_name?newId():null
    let login=input.slug??'corp-'+randomBytes(8).toString('hex')
    for(let i=0;(await db.query('SELECT 1 FROM tenant_route WHERE lower(slug)=lower($1)',[login])).rowCount;i++){
      if(input.slug||i>=4)throw duplicateSlug()
      login='corp-'+randomBytes(8).toString('hex')
    }
    await db.query("SELECT set_config('night.platform_principal',$1,true)",[principal.id])
    await scope(db,tenant,undefined,true)
    try{
      const created=await db.query(`INSERT INTO tenant(id,slug,legal_name,billing_contact,supervisor_only,agency_operations_only,agency_master_password_only)
        VALUES($1,$2,$3,$4,false,true,$5) ON CONFLICT DO NOTHING RETURNING id`,[tenant,login,input.legal_name,input.email,input.password_only])
      if(!created.rowCount)throw duplicateSlug()
      if(!(await db.query('INSERT INTO tenant_route VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING tenant_id',[login,tenant])).rowCount)throw duplicateSlug()
      if(store)await db.query(`INSERT INTO store(id,tenant_id,name,address,business_type,responsible,timezone,cutoff)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[store,tenant,input.store_name,storeTemplate.address,storeTemplate.business_type,storeTemplate.responsible,storeTemplate.timezone,storeTemplate.cutoff])
      await db.query('INSERT INTO platform_registration(tenant_id,supervisor_tenant_id,store_id,created_by,automation_allowed) VALUES($1,$2,$3,$4,true)',[tenant,principal.tenant_id,store,principal.id])
      const invite=await createInvite(db,cfg,tenant,{email:input.email,role:'admin',stores:[]},null)
      await db.query('INSERT INTO tenant_master(tenant_id,staff_id) VALUES($1,$2)',[tenant,invite.id])
      await audit(db,tenant,null,null,'platform.agency.create',tenant,null,{slug:login,password_only:input.password_only,initial_store:!!store})
      await scope(db,principal.tenant_id,undefined,true)
      return {tenant:{id:tenant,slug:login,legal_name:input.legal_name},store:store?{id:store,name:input.store_name}:null,
        invitation:invitation(cfg,invite,input.email,'master',false)}
    }catch(error){
      if((error as {code?:string}).code==='23505')throw duplicateSlug()
      throw error
    }
  })
}

async function directoryScope(db:DB,credential:string|undefined,tenant:string){
  const principal=await platformPrincipal(db,credential)
  if(!(await supervisedTenantIds(db,principal)).includes(tenant))throw missing()
  await scope(db,tenant,undefined,true)
  const {rows:[company]}=await db.query<{id:string;slug:string;legal_name:string;agency:boolean;password_only:boolean}>(`SELECT id,slug,legal_name,
    (agency_operations_only OR EXISTS(SELECT 1 FROM platform_master p WHERE p.agency_id=tenant.id)) AS agency,
    agency_master_password_only AS password_only FROM tenant WHERE id=$1 AND NOT supervisor_only`,[tenant])
  if(!company)throw missing()
  return {company,principal:principal.id}
}
type TeamMember={id:string;email:string;role:string;activated:boolean;disabled:boolean;expires_at:Date|null;is_master:boolean;is_pending:boolean;in_pair:boolean;stores:string[]}
async function members(db:DB,tenant:string){
  const {rows}=await db.query<TeamMember>(`SELECT f.id,f.email,f.role,f.password_hash IS NOT NULL AS activated,f.disabled_at IS NOT NULL AS disabled,
    i.expires_at,coalesce(f.id IN (m.staff_id,m.co_staff_id,m.third_staff_id),false) AS is_master,
    coalesce(f.id=m.pending_staff_id,false) AS is_pending,
    coalesce(f.id IN (p.first_staff_id,p.second_staff_id,p.third_staff_id),false) AS in_pair,
    coalesce((SELECT array_agg(g.store_id ORDER BY g.store_id) FROM store_grant g WHERE g.staff_id=f.id),'{}') AS stores
    FROM staff f LEFT JOIN tenant_master m ON m.tenant_id=f.tenant_id LEFT JOIN agency_master_pair p ON p.tenant_id=f.tenant_id
    LEFT JOIN invite i ON i.tenant_id=f.tenant_id AND i.staff_id=f.id
    WHERE f.tenant_id=$1 AND NOT f.platform_actor ORDER BY f.email`,[tenant])
  return rows
}
export async function directoryTeam(db:DB,credential:string|undefined,tenant:string){
  const {company,principal}=await directoryScope(db,credential,tenant)
  const {stores,deleted_stores}=await directoryStores(db,tenant,principal)
  const {rows:[binding]}=await db.query<{pending_mode:string;pending_staff_id:string|null;co_staff_id:string|null;third_staff_id:string|null}>(
    'SELECT pending_mode,pending_staff_id,co_staff_id,third_staff_id FROM tenant_master WHERE tenant_id=$1',[tenant])
  const team=await members(db,tenant)
  const masterIds=team.filter(m=>m.is_master&&m.activated&&!m.disabled).map(m=>m.id)
  const {rows:active}=await db.query<{staff_id:string;link_id:string;expires_at:Date}>(`
    SELECT staff_id,link_id,expires_at FROM master_password_reset
    WHERE tenant_id=$1 AND staff_id=ANY($2::uuid[]) AND attempts<6 AND expires_at>clock_timestamp()`,[tenant,masterIds])
  const {rows:history}=await db.query<{object_id:string;operation:string;occurred_at:Date}>(`
    SELECT object_id,operation,occurred_at FROM (
      SELECT object_id,operation,occurred_at,row_number() OVER (PARTITION BY object_id ORDER BY id DESC) AS n
      FROM audit WHERE tenant_id=$1 AND object_id=ANY($2::uuid[])
        AND operation IN ('auth.master_recovery.issued','auth.master_recovery.revoked','auth.master_recovery.completed')
    ) recent WHERE n<=5 ORDER BY n`,[tenant,masterIds])
  const membersWithHistory=team.map(member=>({...member,
    active_recovery:active.find(row=>row.staff_id===member.id)??null,
    recovery_history:history
    .filter(row=>row.object_id===member.id).map(row=>({at:row.occurred_at,status:row.operation.split('.').at(-1)}))}))
  return {company,stores,deleted_stores,members:membersWithHistory,master_limit:3,master_count:team.filter(m=>m.is_master).length,
    pending_mode:binding?.pending_staff_id?binding.pending_mode:null,pair_pending:team.some(m=>m.in_pair)}
}
export async function issueDirectoryInvite(db:DB,cfg:Config,credential:string|undefined,tenant:string,input:z.infer<typeof directoryInviteInput>,key:string){
  const {company}=await directoryScope(db,credential,tenant)
  if(!company.agency)throw new Fault(409,'NOT_AGENCY','この法人は従来の管理方式です。契約店舗の管理画面で担当者を管理してください。')
  await enterPlatformTenant(db,credential,tenant)
  const actor=await authenticatePlatformWorkspace(db,credential,tenant)
  return once(db,cfg,actor,'platform.agency.invite',key,input,async()=>{
    await lockDispatch(db,tenant)
    const team=await members(db,tenant),existing=team.find(m=>m.email===input.email)
    const state=await directoryTeam(db,credential,tenant)
    // Restore scoped principal after the read; no trusting browser-provided role or tenant.
    await authenticatePlatformWorkspace(db,credential,tenant)
    if(existing?.disabled||existing?.activated)throw new Fault(409,'AGENCY_MEMBER_EXISTS','この担当者は登録済みまたは無効化済みです。新しい招待ではなく担当者管理で確認してください。')
    if(input.role==='master'){
      if(existing?.is_master){
        const fresh=await createInvite(db,cfg,tenant,{email:input.email,role:'admin',stores:[],mfaRequired:!company.password_only},actor.id)
        return invitation(cfg,fresh,input.email,'master',false)
      }
      if(state.pair_pending||state.pending_mode&&(!existing?.is_pending||state.pending_mode!=='add'))throw new Fault(409,'MASTER_PENDING','先に進行中のマスター招待・引き継ぎを完了してください。')
      if(state.master_count>=state.master_limit)throw new Fault(409,'MASTER_LIMIT','全店舗管理マスターは3名までです。交代はマスター管理・引き継ぎを利用してください。')
      if(existing?.in_pair)throw conflict()
      // The current master workflow preserves existing seats and requires
      // explicit approval after the candidate completes personal registration.
      const issued=await inviteAgencyMaster(db,cfg,actor,input.email,key,{mode:'add'})
      if('url' in issued&&typeof issued.url==='string')return {id:issued.id,email:input.email,role:'master',expires_at:issued.expires_at,url:issued.url,requires_approval:true}
      if(!('invite_code' in issued)||!issued.invite_code||!issued.expires_at)throw conflict()
      return invitation(cfg,{id:issued.id,invite_code:issued.invite_code,expires_at:issued.expires_at},input.email,'master',true)
    }
    if(existing&&(existing.is_master||existing.is_pending||existing.in_pair||existing.role==='admin'))throw new Fault(409,'MASTER_INVITE_EXISTS','この担当者にはマスター招待があります。役割を変更する場合はマスター管理を使用してください。')
    if(input.stores.some(id=>!state.stores.some(s=>s.id===id)))throw missing()
    const fresh=await createInvite(db,cfg,tenant,{email:input.email,role:input.role,stores:input.stores},actor.id)
    return invitation(cfg,fresh,input.email,input.role,false)
  })
}
export async function approveDirectoryMaster(db:DB,credential:string|undefined,tenant:string,target:string){
  const {company}=await directoryScope(db,credential,tenant)
  if(!company.agency)throw missing()
  await enterPlatformTenant(db,credential,tenant)
  const actor=await authenticatePlatformWorkspace(db,credential,tenant)
  return promoteAgencyMaster(db,actor,target,{mode:'add'})
}
