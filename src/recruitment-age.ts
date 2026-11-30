import {parseReportedAge} from '../public/studio/engine.mjs'
import {unseal,type Config,type DB} from './core.js'

// Inspect only this applicant's own encrypted recruitment form responses for this
// tenant/store/channel, not customer profiles, chat logs or other applicants.
// A missing, malformed or ambiguous age is never treated as eligible.
export async function readApplicantAge(db:DB,cfg:Config,identity:{tenant_id:string;store_id:string;channel_id:string;applicant_key:string},formId?:string):Promise<number|null>{
  const {rows}=await db.query<{id:string;answers_box:string}>(`SELECT id,answers_box FROM workflow_response WHERE tenant_id=$1 AND store_id=$2 AND channel_id=$3 AND purpose='recruitment' AND subject=$4 AND ($5::uuid IS NULL OR form_id=$5) ORDER BY submitted_at DESC,id DESC LIMIT 20`,[identity.tenant_id,identity.store_id,identity.channel_id,identity.applicant_key,formId??null])
  for(const row of rows){
    try{
      const data=JSON.parse(unseal(cfg,'form-response:'+row.id,row.answers_box)) as {answers?:{label?:string;value?:string}[]}
      if(!Array.isArray(data.answers))return null
      const fields=data.answers.filter(answer=>typeof answer?.label==='string'&&/^(?:ご)?年齢(?:\(歳\))?$/.test(answer.label.normalize('NFKC').replace(/\s/g,'')))
      if(fields.length)return fields.length===1?parseReportedAge(fields[0].value):null
    }catch{return null}
  }
  return null
}
