import {type DB,type Actor,Fault} from './core.js'
import {intakePlan,type IntakeSettings} from '../public/studio/interview-intake-template.mjs'
import {tagReferences,ruleIssues} from '../public/studio/intake-rules.mjs'
import {storeFeatures} from './store-features.js'
import {type Channel} from './line.js'
import {type Run,type Intake} from './recruitment-intake.js'

export function intakeFields(settings:IntakeSettings){
  const labels:Record<string,string>={name:'名前',station:'最寄駅',age:'年齢'}
  return intakePlan(settings).filter(q=>q.after!=='confirm'&&q.mode!=='message').map(q=>({
    key:q.key,label:labels[q.key]??'追加質問・'+q.text,kind:'text' as const,options:[] as string[],
    // Mandatory on the chosen path. Skipped fields never require a dummy answer.
    required:!q.key.startsWith('extra_'),...(q.key==='name'?{applicant_name:true}:{})
  }))
}
export async function validateRoutes(db:DB,c:Channel,s:IntakeSettings){
  const errors=ruleIssues(s)
  if(errors.length)throw new Fault(422,'INTAKE_RULE',errors[0])
  const refs=tagReferences(s)
  if(!refs.length)return
  const tags=await db.query('SELECT tag_key FROM applicant_tag WHERE store_id=$1 AND active AND tag_key=ANY($2::text[])',[c.store_id,refs])
  if(!(await storeFeatures(db,c.store_id)).recruitment_tags_enabled||tags.rowCount!==refs.length)
    throw new Fault(422,'INTAKE_TAG','有効な採用タグを選び直してください。')
  const targets=s.questions?.flatMap(q=>q.routes?.filter(r=>r.trigger).map(r=>r.add)??[])??[]
  for(const key of targets){
    const flows=await db.query(`SELECT 1 FROM scenario s JOIN scenario_version v ON v.scenario_id=s.id AND v.version=s.published_version
      WHERE s.store_id=$1 AND NOT s.stopped AND NOT s.is_template AND v.graph->>'channel'=$2 AND v.graph->>'trigger'='tag_added'
      AND v.graph->>'triggerTag'=$3 AND v.graph->>'purpose'='recruitment'`,[c.store_id,c.id,key])
    if(flows.rowCount!==1)throw new Fault(422,'INTAKE_TRIGGER','別配信はこのLINEに対象タグで始まる公開中のステップが1件のときだけ指定できます。')
  }
}

export async function archive(db:DB,c:Channel,revision:number,settings:IntakeSettings,actor?:Actor,at?:Date){
  await db.query(`INSERT INTO recruitment_intake_version(tenant_id,store_id,channel_id,revision,settings,actor_id,published_at)
    VALUES($1,$2,$3,$4,$5,$6,coalesce($7,now())) ON CONFLICT DO NOTHING`,[c.tenant_id,c.store_id,c.id,revision,JSON.stringify(settings),actor?.id??null,at??null])
}
export async function history(db:DB,c:Channel){
  const {rows}=await db.query(`SELECT revision,settings,published_at FROM recruitment_intake_version
    WHERE channel_id=$1 ORDER BY revision DESC LIMIT 12`,[c.id])
  const counts=await db.query(`SELECT p.revision,p.question,p.route,count(*)::int AS visitors,
      count(*) FILTER(WHERE EXISTS(SELECT 1 FROM workflow_response r WHERE r.channel_id=p.channel_id
        AND r.form_id=i.form_id AND r.subject=p.subject AND r.submitted_at>=p.entered_at))::int AS applied,
      count(*) FILTER(WHERE EXISTS(SELECT 1 FROM interview_booking b WHERE b.channel_id=p.channel_id
        AND b.applicant_key=p.subject AND b.status='confirmed' AND b.updated_at>=p.entered_at))::int AS booked
    FROM recruitment_intake_path p JOIN recruitment_intake i ON i.channel_id=p.channel_id
    WHERE p.channel_id=$1 AND p.revision=ANY($2::int[]) GROUP BY p.revision,p.question,p.route`,[c.id,rows.map(v=>v.revision)])
  return {history:rows,metrics:counts.rows.map(m=>{
    const q=intakePlan(rows.find(r=>r.revision===m.revision).settings).find(x=>x.key===m.question)
    return {...m,name:(q?.text??'質問')+' ／ '+(q?.routes?.[m.route]?.label??'その他'),post:q?.after==='confirm'}
  })}
}
export async function markPath(db:DB,c:Channel,run:Run,key:string,index:number){
  await db.query(`INSERT INTO recruitment_intake_path(tenant_id,store_id,channel_id,revision,question,route,subject)
    VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,[c.tenant_id,c.store_id,c.id,run.config_revision,key,index,run.applicant_key])
}
type Live=Intake&{live:IntakeSettings;live_revision:number;live_at:Date;form_id:string}
export async function pinned(db:DB,live:Live,revision:number):Promise<Live|undefined>{
  if(revision===live.live_revision)return live
  const {rows:[version]}=await db.query(`SELECT settings,published_at FROM recruitment_intake_version
    WHERE channel_id=$1 AND revision=$2 AND NOT retired`,[live.channel_id,revision])
  if(version)return {...live,live:version.settings,live_at:version.published_at,live_revision:revision}
}
