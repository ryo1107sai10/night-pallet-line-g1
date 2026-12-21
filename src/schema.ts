import { poolLookup } from './db-session.js'
import type pg from 'pg'

// One release manifest is shared by migration, startup and health checks.
export const migrationVersions = ['001_g1','002_scenarios','003_operations','004_interviews','005_interview_hours',
    '006_interview_availability','007_store_features','008_forms_sources','009_campaigns','010_contact_menus','011_inbox',
    '012_interviewer_calendar','013_guest_interviews','014_line_modules','015_line_onboarding','016_tenant_master','017_platform_master','018_agency_handoff','019_agency_master_management',
    '020_tour_revisions','021_supervisor_handoff','022_interview_link_tokens','023_liff_free_links',
    '024_registration_flow','025_remove_liff','026_recruitment_delivery','027_agency_master_self_service',
    '028_registered_supervision','029_operations_usability','030_agency_operations','031_applicant_tags','032_master_password_reset','033_rich_menu_tags','034_source_test','035_tag_verification','036_self_service_calendar','037_studio_library','038_studio_pro','039_studio_media','040_agency_co_master','041_recruitment_intake','042_piyomaru','043_health_materials','044_case_insensitive_login_id','045_agency_master_pair_handoff','046_agency_pair_password_login','047_agency_third_master','048_agency_master_login_policy','049_interview_recurrence','050_managed_calendar_write','051_google_calendar_title','052_google_calendar_named_default','053_official_holiday_catalog','054_agency_directory','055_primary_google_calendar','056_primary_calendar_oauth','057_interview_line_confirmation','058_line_connection_reset','059_google_calendar_invites','060_google_events_oauth','061_business_interview_hours','062_intake_age_review','063_weekly_interview_hours','064_reception_day_holidays','065_supervisor_recovery_links',
    '066_supervisor_recovery_24h','067_line_message_budget','068_agency_authentication','069_line_connection_probe','070_intake_questions','071_intake_routes','072_store_archive']

export function migrationTarget(ownerAddress:string|undefined,appAddress:string|undefined){
  if(!ownerAddress||!appAddress)throw new Error('Migration and application database URLs are required.')
  const owner=new URL(ownerAddress),app=new URL(appAddress)
  if(owner.hostname!==app.hostname||owner.port!==app.port||owner.pathname!==app.pathname||
    owner.searchParams.get('host')!==app.searchParams.get('host')){
    throw new Error('Migration and application database targets differ.')
  }
  const ownerUser=decodeURIComponent(owner.username),appUser=decodeURIComponent(app.username)
  if(owner.hostname.endsWith('.pooler.supabase.com')){
    const m=/^night_owner\.([a-z0-9]{20})$/.exec(ownerUser),a=/^night_app\.([a-z0-9]{20})$/.exec(appUser)
    if(!m||!a||m[1]!==a[1]||owner.port!=='5432'&&owner.port!==''||
      owner.searchParams.get('sslmode')!=='verify-full'||app.searchParams.get('sslmode')!=='verify-full'){
      throw new Error('Migration and application Supabase project or role differs.')
    }
    return 'night_app'
  }
  if(!/^[a-z][a-z0-9_]{0,61}$/.test(appUser)||ownerUser===appUser)throw new Error('Invalid application role.')
  return appUser
}

export async function assertSchemaCurrent(pool:pg.Pool){
  const {rows}=await poolLookup<{version:string}>(pool,'schema',[migrationVersions])
  if(rows.length!==migrationVersions.length)throw new Error('Database schema is not ready for this release.')
}
