import type {Config,DB} from './core.js'
import type {IntakeSettings} from '../public/studio/interview-intake-template.mjs'
import {matchesIntakeAgeGate} from '../public/studio/interview-intake-template.mjs'
import {readApplicantAge} from './recruitment-age.js'
import {isAgeInputField} from '../public/interview/age-field.mjs'

type Subject={tenant_id:string;store_id:string;channel_id:string;applicant_key:string}
// Fail closed on missing evidence. Tag re-additions, cancellations and later
// applications must not start this flow. Recheck under the dispatch lock.
export async function firstApplicationEligible(db:DB,cfg:Config,person:Subject,event:string){
  const {rows:[r]}=await db.query<{form_id:string;chat_only:boolean;fields:Parameters<typeof isAgeInputField>[0][];live:IntakeSettings|null}>(`
    SELECT w.form_id,f.chat_only,f.fields,i.live
    FROM applicant_event e JOIN workflow_response w
      ON w.channel_id=e.channel_id AND w.subject=e.applicant_key AND e.origin_key='form:'||w.id::text
    JOIN store s ON s.id=e.store_id AND s.tenant_id=e.tenant_id AND s.recruitment_enabled AND s.forms_enabled
      AND s.interviews_enabled AND s.token_interviews_enabled
    JOIN workflow_form f ON f.id=w.form_id AND f.channel_id=w.channel_id AND f.revision=w.form_revision
    JOIN recruitment_case rc ON rc.channel_id=e.channel_id AND rc.applicant_key=e.applicant_key
    LEFT JOIN recruitment_intake i ON i.channel_id=e.channel_id
    WHERE e.id=$1 AND e.tenant_id=$2 AND e.store_id=$3 AND e.channel_id=$4 AND e.applicant_key=$5
      AND e.kind='form' AND rc.stage='applied' AND f.published AND w.purpose='recruitment'
      AND (NOT f.chat_only OR (i.live IS NOT NULL AND i.form_id=w.form_id AND i.live_at<=e.happened_at))
      AND NOT EXISTS (SELECT 1 FROM workflow_response p WHERE p.channel_id=w.channel_id AND p.purpose=w.purpose AND p.subject=w.subject AND p.id<>w.id)
      AND NOT EXISTS (SELECT 1 FROM interview_booking b WHERE b.channel_id=e.channel_id AND b.applicant_key=e.applicant_key)
      AND NOT EXISTS (SELECT 1 FROM recruitment_intake_run a WHERE a.channel_id=e.channel_id AND a.applicant_key=e.applicant_key AND a.stage IN ('age','age_review'))`,
    [event,person.tenant_id,person.store_id,person.channel_id,person.applicant_key])
  if(!r)return false
  if(r.chat_only||r.live?.ageGate||r.fields.some(isAgeInputField)){
    const age=await readApplicantAge(db,cfg,person,r.form_id)
    if(age===null||r.live?.ageGate&&!matchesIntakeAgeGate(r.live.ageGate,age))return false
  }
  return true
}
