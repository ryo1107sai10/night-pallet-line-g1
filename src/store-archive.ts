import {z} from 'zod'
import {audit,conflict,Fault,missing,once,revision,scope,text,uuid,type Config,type DB} from './core.js'
import {lockDispatch,setStop} from './jobs.js'
import {authenticatePlatformWorkspace,enterPlatformTenant,requireSupervisor} from './platform.js'

export const archiveInput=z.strictObject({
  action:z.enum(['delete','restore']), revision, name:text(100), reason:text(200), connections:z.array(uuid),
})

// Scoped by the verified platform supervisor in directoryTeam. The flag is
// transaction-local and never used by store selection or staff endpoints.
export async function directoryStores(db:DB,tenant:string,principal:string) {
  await db.query("SELECT set_config('night.trash_scope',$1,true),set_config('night.platform_principal',$2,true)",[tenant,principal])
  const {rows}=await db.query(`SELECT s.id,s.name,s.address,s.revision,s.auto_enabled,s.stopped,a.deleted_at,
      coalesce((SELECT json_agg(json_build_object('id',c.id,'label',c.label,'basic_id',c.basic_id) ORDER BY c.id)
        FROM channel c WHERE c.store_id=s.id AND c.tenant_id=s.tenant_id AND c.disconnected_at IS NULL),'[]') AS connections
    FROM store s LEFT JOIN store_archive a ON a.store_id=s.id AND a.tenant_id=s.tenant_id
    WHERE s.tenant_id=$1 ORDER BY a.deleted_at DESC NULLS FIRST,s.name,s.id`,[tenant])
  await db.query("SELECT set_config('night.trash_scope','',true),set_config('night.platform_principal','',true)")
  return {stores:rows.filter(s=>!s.deleted_at),deleted_stores:rows.filter(s=>s.deleted_at)}
}

async function checkReservations(db:DB,id:string) {
  const {rows:[busy]}=await db.query(`SELECT
    EXISTS(SELECT 1 FROM interview_booking b JOIN interview_slot s ON s.id=b.slot_id
      WHERE b.store_id=$1 AND b.status='confirmed' AND s.ends_at>now()) AS interview,
    EXISTS(SELECT 1 FROM visit_booking b JOIN booking_slot s ON s.id=b.slot_id
      WHERE b.store_id=$1 AND b.status IN ('pending','confirmed') AND s.ends_at>now()) AS visit,
    EXISTS(SELECT 1 FROM interview_line_request WHERE store_id=$1 AND state='pending' AND expires_at>now()) AS pending,
    EXISTS(SELECT 1 FROM interview_google_sync WHERE store_id=$1 AND status='queued') AS syncing`,[id])
  if(busy.interview||busy.visit)throw new Fault(409,'STORE_HAS_BOOKINGS','終了前の予約があります。面談・来店予約を確認し、日程終了後かキャンセル対応後に削除してください。')
  if(busy.pending)throw new Fault(409,'STORE_PENDING_BOOKING','LINEで確認待ちの予約操作があります。回答または有効期限が切れるまでお待ちください。')
  if(busy.syncing)throw new Fault(409,'STORE_SYNC_PENDING','Googleカレンダーに未反映の予定があります。面談管理で同期状態を確認してください。')
}

async function closeAccess(db:DB,id:string) {
  // Old links and unprocessed messages must not become valid again on restore.
  await db.query("UPDATE interview_link_token SET revoked_at=now() WHERE store_id=$1 AND revoked_at IS NULL",[id])
  await db.query("UPDATE link_token SET revoked_at=now() WHERE store_id=$1 AND revoked_at IS NULL",[id])
  await db.query("UPDATE interview_line_request SET state='expired',payload_box=NULL,resolved_at=now() WHERE store_id=$1 AND state='pending'",[id])
  await db.query("UPDATE webhook_event SET processed_at=now(),recipient_box=NULL,intake_phrase_box=NULL WHERE store_id=$1 AND processed_at IS NULL",[id])
  await db.query("UPDATE line_onboarding SET guide_hash=NULL,guide_box=NULL,guide_expires_at=NULL,revision=revision+1 WHERE store_id=$1 AND guide_hash IS NOT NULL",[id])
  for(const table of ['customer_session','interview_session','interview_google_session','line_module_session',
    'calendar_link_request','line_onboarding_route']){
    await db.query('DELETE FROM '+table+' WHERE store_id=$1 AND tenant_id=scope_tenant()',[id])
  }
}

export async function changeStoreArchive(db:DB,cfg:Config,credential:string|undefined,tenant:string,id:string,
  input:z.infer<typeof archiveInput>,key:string) {
  await enterPlatformTenant(db,credential,tenant)
  const actor=await authenticatePlatformWorkspace(db,credential,tenant)
  requireSupervisor(actor)
  await scope(db,tenant,id)
  return once(db,cfg,actor,'platform.store.archive',key,{tenant,id,...input},async()=>{
    await lockDispatch(db,tenant)
    const restore=input.action==='restore'
    if(restore)await db.query("SELECT set_config('night.trash_scope',$1,true)",[tenant])
    const {rows:[store]}=await db.query(`SELECT s.name,s.revision,s.stopped,s.auto_enabled,
        EXISTS(SELECT 1 FROM store_archive a WHERE a.store_id=s.id) AS deleted
      FROM store s WHERE s.id=$1 AND s.tenant_id=$2 FOR UPDATE`,[id,tenant])
    if(!store||store.deleted!==restore)throw missing()
    if(store.revision!==input.revision)throw conflict()
    if(input.name!==store.name)throw new Fault(400,'STORE_NAME_MISMATCH','店舗名が一致しません。表示されている店舗名を入力してください。')
    const {rows:channels}=await db.query('SELECT id FROM channel WHERE store_id=$1 AND disconnected_at IS NULL ORDER BY id FOR UPDATE',[id])
    if(input.connections.length!==channels.length||channels.some((c,i)=>c.id!==input.connections[i]))throw conflict()
    let cancelled=0
    if(restore) {
      const removed=await db.query('DELETE FROM store_archive WHERE tenant_id=$1 AND store_id=$2',[tenant,id])
      if(removed.rowCount!==1)throw conflict()
      await db.query('UPDATE store SET revision=revision+1,stopped=true,auto_enabled=false WHERE id=$1',[id])
    }else{
      await checkReservations(db,id)
      const stopped=await setStop(db,actor,'store',id,true,store.revision,input.reason,id)
      if(stopped.in_flight)throw new Fault(409,'STORE_SENDING','配信処理中です。完了してから削除してください。')
      cancelled=stopped.cancelled
      await closeAccess(db,id)
      await db.query('UPDATE store SET auto_enabled=false WHERE id=$1',[id])
      await db.query('INSERT INTO store_archive (tenant_id,store_id) VALUES ($1,$2)',[tenant,id])
    }
    await audit(db,tenant,id,actor.id,restore?'store.restore':'store.delete',id,input.reason,
      {revision:store.revision,was_stopped:store.stopped,was_automatic:store.auto_enabled,connections:channels.length,cancelled})
    return {id,deleted:!restore,stopped:true,cancelled}
  })
}
