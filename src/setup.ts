import { readFile } from 'node:fs/promises'
import type pg from 'pg'
import { z } from 'zod'
import { audit, configFromEnvironment, email, newId, poolFor, scope, slug, text, tx, type DB } from './core.js'
import { createInvite } from './auth.js'
import { prepareSupervisorHandoff } from './supervisor-handoff.js'
import { migrationVersions, migrationTarget } from './schema.js'

export async function migrate(pool: pg.Pool, role: string) {
  if (!/^[a-z][a-z0-9_]{0,61}$/.test(role)) throw new Error('Invalid application role.')

  await tx(pool, async db => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('night.migrate'))")
    await db.query('CREATE SCHEMA IF NOT EXISTS night')
    await db.query('CREATE TABLE IF NOT EXISTS night.schema_migration(version text PRIMARY KEY)')
    for (const version of migrationVersions) {
      if ((await db.query('SELECT 1 FROM night.schema_migration WHERE version=$1',[version])).rowCount) continue
      await db.query(await readFile(new URL('../db/'+version+'.sql',import.meta.url),'utf8'))
      await db.query('INSERT INTO night.schema_migration VALUES($1)',[version])
    }
    await db.query(`GRANT USAGE ON SCHEMA night TO ${role}`)
    await db.query(`GRANT SELECT ON night.schema_migration TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON night.staff,night.staff_session,night.invite,
      night.invite_route,night.auth_rate,night.operation,night.tester,night.test_send,night.channel_relationship,
      night.webhook_event,night.store_grant,night.channel,night.store TO ${role}`)
    await db.query(`GRANT SELECT ON night.tenant_route,night.tenant_master,night.platform_master TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON night.agency_master_pair TO ${role}`)
    await db.query(`GRANT UPDATE (staff_id,co_staff_id,third_staff_id,pending_staff_id,pending_mode,pending_replace_id) ON night.tenant_master TO ${role}`)
    await db.query(`GRANT SELECT,INSERT ON night.tour_revision TO ${role}`)
    await db.query(`GRANT SELECT,DELETE ON night.supervisor_handoff TO ${role}`)
    await db.query(`GRANT SELECT,DELETE,INSERT (tenant_id,staff_id,token_hash,expires_at),UPDATE (attempts) ON night.master_password_reset TO ${role}`)
    await db.query(`GRANT SELECT,DELETE,INSERT (tenant_id,staff_id,purpose,token_hash,expires_at),
      UPDATE (attempts,secret,challenge_hash,verify_until,token_hash,verified_step) ON night.master_factor_setup TO ${role}`)
    await db.query(`GRANT SELECT,UPDATE ON night.tenant TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.scenario TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON night.studio_editor TO ${role}`)
    await db.query(`GRANT SELECT,INSERT ON night.studio_media,night.studio_media_route TO ${role}`)
    await db.query(`GRANT SELECT,INSERT ON night.scenario_version TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,DELETE ON night.store_archive TO ${role}`)
    await db.query(`GRANT SELECT,INSERT ON night.channel_route,night.audit TO ${role}`)
    await db.query(`GRANT UPDATE (disconnected_at) ON night.channel_route TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.customer,night.booking_slot,night.visit_booking,
      night.delivery_event,night.enrollment,night.automatic_send TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.applicant_event,night.applicant_enrollment,
      night.applicant_send TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.applicant_tag,night.applicant_tag_subject,night.applicant_tag_assignment,night.applicant_tag_campaign TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.customer_tag_rule TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON night.customer_tag_filter TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.store_health_check,night.store_acceptance,night.piyomaru_material_revision TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.piyomaru_settings,night.piyomaru_usage,night.piyomaru_job,night.piyomaru_knowledge TO ${role}`)
    await db.query(`GRANT SELECT,INSERT ON night.piyomaru_proof TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,DELETE ON night.piyomaru_note TO ${role}`)
    await db.query(`GRANT SELECT,INSERT ON night.recruitment_intake_version,night.recruitment_intake_path TO ${role}`)
    await db.query(`GRANT UPDATE(retired) ON night.recruitment_intake_version TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.recruitment_intake,night.recruitment_intake_run TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.workflow_form,night.recruitment_case,night.workflow_source TO ${role}`)
    await db.query(`GRANT UPDATE (followup_box) ON night.workflow_response TO ${role}`)
    await db.query(`GRANT SELECT,INSERT ON night.workflow_response,night.workflow_attribution TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.campaign,night.campaign_delivery TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.workflow_contact,night.workflow_menu,night.service_delivery TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON night.interview_waitlist TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON night.line_handoff TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.inbox_thread,night.inbox_message,night.inbox_template TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.interview_host,night.interview_google_sync TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON night.interview_google_session,night.interview_google_calendar,night.interview_shared_calendar TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON night.calendar_link_request,night.calendar_link_request_route TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON night.line_module_session TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.line_onboarding,night.line_probe TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,DELETE ON night.line_onboarding_route TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,DELETE ON night.interview_block TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.interview_slot,night.interview_booking,night.interview_recurring_rule TO ${role}`)
    await db.query(`GRANT SELECT,UPDATE ON night.japan_holiday_catalog TO ${role}`)
    await db.query(`GRANT SELECT,INSERT ON night.japan_holiday_change TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,DELETE ON night.interview_session TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON night.interview_link_token TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.interview_line_request,night.interview_abuse_control,night.interview_abuse_event TO ${role}`)
    await db.query(`GRANT INSERT ON night.tenant,night.tenant_route,night.tenant_master TO ${role}`)
    await db.query(`GRANT SELECT,INSERT ON night.platform_registration TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE ON night.store_setup TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON night.link_token TO ${role}`)
    await db.query(`GRANT SELECT,INSERT,DELETE ON night.customer_session TO ${role}`)
    await db.query(`GRANT SELECT,INSERT ON night.preference_event,night.delivery_note,night.applicant_note TO ${role}`)
    await db.query(`GRANT USAGE ON SEQUENCE night.audit_id_seq,night.delivery_note_id_seq,night.applicant_note_id_seq TO ${role}`)
  })
}

type BootstrapInput = { slug: string; name: string; email: string; billing_contact?: string }

async function firstInvite(db:DB,cfg:ReturnType<typeof configFromEnvironment>,data:BootstrapInput,supervisorOnly:boolean) {
  const {rows:[registered]}=await db.query<{tenant_id:string}>('SELECT tenant_id FROM tenant_route WHERE lower(slug)=lower($1)',[data.slug])
  const id=registered?.tenant_id??newId()
  await scope(db,id,undefined,true)
  if (registered) {
    const {rows:[first]}=await db.query(`SELECT f.id FROM staff f JOIN tenant t ON t.id=f.tenant_id
      WHERE f.tenant_id=$2 AND f.email=$1 AND f.role='admin' AND NOT f.platform_actor AND t.supervisor_only=$3
      AND f.password_hash IS NULL AND f.disabled_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM tenant_master m WHERE m.tenant_id=f.tenant_id AND m.staff_id<>f.id)`,
    [data.email,id,supervisorOnly])
    if (!first) throw new Error('法人IDは既に使用されています。')
  } else {
    await db.query('INSERT INTO tenant(id,slug,legal_name,billing_contact,supervisor_only) VALUES($1,$2,$3,$4,$5)',
      [id,data.slug,data.name,data.billing_contact??data.email,supervisorOnly])
    await db.query('INSERT INTO tenant_route VALUES($1,$2)',[data.slug,id])
  }
  const invite=await createInvite(db,cfg,id,{email:data.email,role:'admin',stores:[]},null)
  await db.query('INSERT INTO tenant_master (tenant_id,staff_id) VALUES ($1,$2) ON CONFLICT (tenant_id) DO NOTHING',
    [id,invite.id])
  return {invite,id}
}

export async function bootstrap(pool:pg.Pool,cfg:ReturnType<typeof configFromEnvironment>,data:BootstrapInput) {
  return tx(pool,async db=>(await firstInvite(db,cfg,data,false)).invite)
}

export async function inviteSupervisor(pool:pg.Pool,cfg:ReturnType<typeof configFromEnvironment>,
  data:BootstrapInput & { agency: string; displayName: string }) {
  return tx(pool,async db=>{
    await db.query("SELECT pg_advisory_xact_lock(hashtext('night.platform_master'))")
    const {rows:[agency]}=await db.query<{tenant_id:string}>('SELECT tenant_id FROM tenant_route WHERE lower(slug)=lower($1)',[data.agency])
    if (!agency) throw new Error('管理対象の法人が見つかりません。')
    await scope(db,agency.tenant_id)
    if (!(await db.query('SELECT 1 FROM tenant WHERE NOT supervisor_only')).rowCount) {
      throw new Error('管理会社の法人IDを指定してください。')
    }
    const {invite,id}=await firstInvite(db,cfg,data,true)
    const result=await db.query(`INSERT INTO platform_master (tenant_id,staff_id,agency_id,display_name)
      VALUES ($1,$2,$3,$4) ON CONFLICT (singleton) DO UPDATE
      SET tenant_id=excluded.tenant_id,staff_id=excluded.staff_id,agency_id=excluded.agency_id,display_name=excluded.display_name
      WHERE platform_master.agency_id IS NULL
        OR (platform_master.tenant_id,platform_master.staff_id)=(excluded.tenant_id,excluded.staff_id)`,
    [id,invite.id,agency.tenant_id,data.displayName])
    if (!result.rowCount) throw new Error('監督者が既に登録されています。')
    await audit(db,id,null,null,'platform.designated',invite.id,null,{agency_id:agency.tenant_id})
    return invite
  })
}

// Owner-only rename: both directories change atomically; the permanent tenant UUID is preserved.
export async function renameAgencyLoginId(pool:pg.Pool,current:string,next:string) {
  const oldId=slug.parse(current),newId=slug.parse(next)
  return tx(pool,async db=>{
    const {rows:[route]}=await db.query<{tenant_id:string;slug:string}>(
      'SELECT tenant_id,slug FROM tenant_route WHERE lower(slug)=lower($1) FOR UPDATE',[oldId])
    if(!route)throw new Error('変更元の法人IDが見つかりません。')
    await scope(db,route.tenant_id,undefined,true)
    const {rows:[tenant]}=await db.query<{slug:string;legal_name:string}>(`SELECT slug,legal_name FROM tenant t
      WHERE t.id=$1 AND NOT t.supervisor_only AND (t.agency_operations_only OR EXISTS(SELECT 1 FROM platform_master p WHERE p.agency_id=t.id)) FOR UPDATE`,[route.tenant_id])
    if(!tenant||tenant.slug!==route.slug)throw new Error('管理会社の法人情報とログインディレクトリを確認してください。')
    if((await db.query('SELECT 1 FROM tenant_route WHERE lower(slug)=lower($1) AND tenant_id<>$2',[newId,route.tenant_id])).rowCount)throw new Error('変更先の法人IDはすでに使われています。')
    if(tenant.slug!==newId){
      const updated=await db.query('UPDATE tenant_route SET slug=$2 WHERE tenant_id=$1',[route.tenant_id,newId])
      const changed=await db.query('UPDATE tenant SET slug=$2 WHERE id=$1',[route.tenant_id,newId])
      if(updated.rowCount!==1||changed.rowCount!==1)throw new Error('法人IDを変更できませんでした。')
      await audit(db,route.tenant_id,null,null,'agency.login_id_renamed',route.tenant_id,null,{previous:tenant.slug,current:newId})
    }
    return {login_id:newId,legal_name:tenant.legal_name,changed:tenant.slug!==newId}
  })
}

// Run with the migration database role. Web and worker roles can only read this binding.
export async function designateMaster(pool:pg.Pool,tenantSlug:string,address:string) {
  return tx(pool,async db=>{
    const {rows:[tenant]}=await db.query<{tenant_id:string}>('SELECT tenant_id FROM tenant_route WHERE lower(slug)=lower($1)',[tenantSlug])
    if (!tenant) throw new Error('該当する法人が見つかりません。')
    await scope(db,tenant.tenant_id,undefined,true)
    await db.query('SELECT id FROM tenant WHERE id=$1 FOR UPDATE',[tenant.tenant_id])
    const {rows:[staff]}=await db.query<{id:string}>(`SELECT id FROM staff WHERE tenant_id=$1 AND email=$2
      AND role='admin' AND NOT platform_actor AND password_hash IS NOT NULL AND disabled_at IS NULL FOR UPDATE`,[tenant.tenant_id,address])
    if (!staff) throw new Error('有効な法人管理者アカウントを指定してください。')
    const result=await db.query(`INSERT INTO tenant_master(tenant_id,staff_id) VALUES($1,$2)
      ON CONFLICT (tenant_id) DO UPDATE SET staff_id=excluded.staff_id,pending_staff_id=NULL,
        pending_mode='replace',pending_replace_id=NULL
      WHERE tenant_master.staff_id<>excluded.staff_id AND tenant_master.co_staff_id IS DISTINCT FROM excluded.staff_id AND tenant_master.third_staff_id IS DISTINCT FROM excluded.staff_id
      RETURNING staff_id`,[tenant.tenant_id,staff.id])
    if (result.rowCount) {
      await db.query(`DELETE FROM staff_session s USING staff f WHERE s.staff_id=f.id
        AND s.tenant_id=$1 AND f.tenant_id=s.tenant_id AND f.role='admin'
        AND NOT EXISTS (SELECT 1 FROM tenant_master m WHERE m.tenant_id=f.tenant_id AND f.id IN (m.staff_id,m.co_staff_id,m.third_staff_id))`,[tenant.tenant_id])
      await audit(db,tenant.tenant_id,null,null,'master.designated',staff.id)
    }
  })
}

// Explicit infrastructure-owner configuration for one agency. Never affects a supervisor or other tenant.
export async function enableAgencyMasterPasswordLogin(pool:pg.Pool,tenantSlug:string){
  return tx(pool,async db=>{
    const {rows:[directory]}=await db.query<{tenant_id:string}>('SELECT tenant_id FROM tenant_route WHERE lower(slug)=lower($1)',[tenantSlug])
    if(!directory)throw new Error('該当する法人が見つかりません。')
    await scope(db,directory.tenant_id,undefined,true)
    const {rows:[tenant]}=await db.query<{id:string;slug:string;agency_master_password_only:boolean}>(`SELECT id,slug,agency_master_password_only FROM tenant WHERE id=$1 AND agency_operations_only AND NOT supervisor_only FOR UPDATE`,[directory.tenant_id])
    if(!tenant)throw new Error('エールのような管理会社専用の法人を指定してください。')
    if(!(await db.query('SELECT 1 FROM tenant_master WHERE tenant_id=$1 FOR UPDATE',[tenant.id])).rowCount)throw new Error('マスターが登録されていません。')
    if(!tenant.agency_master_password_only){
      await db.query('UPDATE tenant SET agency_master_password_only=true WHERE id=$1',[tenant.id])
      // Existing passwords, TOTP registrations, sessions and invitations are preserved.
      // A previously issued password-reset link must not silently become less restrictive.
      await db.query(`DELETE FROM master_password_reset r USING staff f WHERE r.tenant_id=$1 AND (r.tenant_id,r.staff_id)=(f.tenant_id,f.id) AND f.mfa_required`,[tenant.id])
      await audit(db,tenant.id,null,null,'agency.master_password_only_enabled',tenant.id,null,{login_id:tenant.slug})
    }
    return {login_id:tenant.slug,password_only:true,changed:!tenant.agency_master_password_only}
  })
}

export async function limitAgencyOperations(pool:pg.Pool,tenantSlug:string) {
  return tx(pool,async db=>{
    const {rows:[tenant]}=await db.query<{tenant_id:string}>('SELECT tenant_id FROM tenant_route WHERE lower(slug)=lower($1)',[tenantSlug])
    if(!tenant)throw new Error('該当する法人が見つかりません。')
    await scope(db,tenant.tenant_id,undefined,true)
    const {rowCount}=await db.query(`UPDATE tenant t SET agency_operations_only=true WHERE t.id=$1
      AND NOT t.supervisor_only AND NOT t.agency_operations_only AND EXISTS (
        SELECT 1 FROM platform_master p WHERE p.agency_id=t.id OR EXISTS (
          SELECT 1 FROM platform_registration r WHERE r.tenant_id=t.id AND r.supervisor_tenant_id=p.tenant_id
        )
      )`,[tenant.tenant_id])
    if(rowCount)await audit(db,tenant.tenant_id,null,null,'agency.operations_limited',tenant.tenant_id)
    const {rows:[state]}=await db.query<{agency_operations_only:boolean}>(
      'SELECT agency_operations_only FROM tenant WHERE id=$1',[tenant.tenant_id])
    if(!state?.agency_operations_only)throw new Error('監督対象の法人であることを確認してください。')
  })
}

if (import.meta.main) {
  const role = migrationTarget(process.env.MIGRATION_DATABASE_URL,process.env.DATABASE_URL)
  const migrationPool = poolFor(process.env.MIGRATION_DATABASE_URL)
  try {
    await migrate(migrationPool,role)
    const [tenant, name, address, billing] = process.argv.slice(2)
    if (tenant==='--invite-supervisor') {
      const [agency,supervisor,organization,displayName,recipient]=process.argv.slice(3)
      const data=z.object({agency:slug,slug,name:text(120),displayName:text(120),email})
        .parse({agency,slug:supervisor,name:organization,displayName,email:recipient})
      const invite=await inviteSupervisor(migrationPool,configFromEnvironment(),data)
      console.log(JSON.stringify(invite,null,2))
    } else if (tenant==='--supervisor-handoff') {
      const data=z.strictObject({tenant:slug,address:email,nextSlug:slug.optional()}).parse({tenant:name,address,nextSlug:billing})
      const result=await prepareSupervisorHandoff(migrationPool,configFromEnvironment(),data)
      console.log(JSON.stringify(result,null,2))
    } else if (tenant==='--rename-agency') {
      console.log(JSON.stringify(await renameAgencyLoginId(migrationPool,slug.parse(name),slug.parse(address))))
    } else if (tenant==='--master-password-only') {
      console.log(JSON.stringify(await enableAgencyMasterPasswordLogin(migrationPool,slug.parse(name))))
    } else if (tenant==='--master') {
      await designateMaster(migrationPool,slug.parse(name),email.parse(address))
      console.log('マスターアカウントを指定しました。')
    } else if (tenant==='--limit-agency') {
      await limitAgencyOperations(migrationPool,slug.parse(name))
      console.log('管理会社の運用権限を適用しました。')
    } else if (tenant) {
      const data = z.object({ slug, name:text(120), email, billing_contact:email.optional() })
        .parse({slug:tenant,name,email:address,billing_contact:billing})
      console.log(JSON.stringify(await bootstrap(migrationPool,configFromEnvironment(),data),null,2))
    } else {
      console.log('PostgreSQL マイグレーション適用済み。')
    }
  } finally {
    await migrationPool.end()
  }
}
