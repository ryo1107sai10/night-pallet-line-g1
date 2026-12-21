import { poolLookup } from './db-session.js'
import {finishProbe,probeReceipt} from './line-probe.js'
import {expireCalendarRequests} from './calendar-link-request.js'
import {handleInterviewAction} from './interview-confirmation.js'
import {processIntake} from './recruitment-intake.js'
import {resolveRichButtons} from '../public/studio/message-format.mjs'
import type pg from 'pg'
import { Fault, type Actor, type Config, type DB, type Route, audit, automationForScopedStore, automationForRoute, conflict, scope, seal, tx, unseal } from './core.js'
import { automaticRelationshipReady, channel, channelCredentials, channelTestReady, evidence, testDeliveryConfirmed, LineAPI, userKey } from './line.js'

import { messageBudget } from './delivery-budget.js'
import { lockDispatch } from './dispatch-lock.js'
import { endScope, locationOf, processCustomerWebhook, runAutomation } from './automation.js'
import { endApplicantScope, processRecruitmentWebhook, runRecruitmentAutomation } from './recruitment-automation.js'
import { INTERVIEW_LINK_MARKER, interviewLinkEligible, issueInterviewLink, issueInterviewLinkToken } from './interview-link.js'
import { CUSTOMER_LINK_MARKER, customerLinkEligible, issueCustomerLink, issueCustomerLinkToken } from './customer-link.js'
import { deliverCampaign } from './campaigns.js'
import { updateRichMenu } from './rich-menus.js'
import { deliverService } from './service-delivery.js'
import { googleFromEnvironment } from './interview-availability.js'
import { runGoogleSync } from './interview-hosts.js'
import { maintainInterviewRecurrence } from './interviews.js'
import {refreshJapanHolidays} from './japan-holidays.js'
import {sourceTestProof} from './sources.js'
import {tagTestFacts} from './applicant-tags.js'
export { lockDispatch } from './dispatch-lock.js'

const targets = {
  tenant: { table: 'tenant', constraint: 'true' },
  store: { table: 'store', constraint: 'store_id=$1' },
  channel: { table: 'channel', constraint: 'channel_id=$1' },
} as const

export async function setStop(db: DB, actor: Actor, level: keyof typeof targets, id: string,
  stopped: boolean, revision: number, reason: string, storeId: string | null) {
  await lockDispatch(db, actor.tenant_id)
  const target = targets[level]
  const updated = await db.query(`UPDATE ${target.table} SET stopped=$2,revision=revision+1,delivery_version=delivery_version+1
    WHERE id=$1 AND revision=$3 RETURNING revision`,[id,stopped,revision])
  if (!updated.rowCount) throw conflict()
  let inFlight = 0
  let cancelled = 0
  if (stopped) {
    const args = level === 'tenant' ? [] : [id]
    await db.query(`UPDATE line_probe SET failure='stopped' WHERE completed_at IS NULL AND failure IS NULL
      AND expires_at>now() AND ${target.constraint}`,args)
    await db.query(`UPDATE recruitment_intake_run SET stage='cancelled',answers_box=NULL WHERE stage NOT IN ('complete','cancelled') AND ${target.constraint}`,args)
    const automatic = await endScope(db,target.constraint,args,'緊急停止')
    const applicant = await endApplicantScope(db,target.constraint,args,'緊急停止')
    const active = await db.query(`SELECT count(*)::int AS count FROM test_send
      WHERE status='submitting' AND ${target.constraint}`,args)
    inFlight = active.rows[0].count + automatic.inFlight + applicant.inFlight
    const pending = await db.query(`UPDATE test_send SET status='cancelled'
      WHERE status='queued' AND ${target.constraint}`,args)
    cancelled = (pending.rowCount ?? 0) + automatic.ended + applicant.ended
    // Ambiguous prior attempts stay visible as unknown and are never resumed after this stop.
    await db.query(`UPDATE test_send SET next_at='infinity'
      WHERE status IN ('unknown','submitting') AND ${target.constraint}`,args)
    await db.query(`UPDATE campaign SET state='stopped' WHERE state<>'stopped' AND ${target.constraint}`,args)
    for(const queue of ['campaign_delivery','service_delivery']){
      const result=await db.query<{in_flight:number;cancelled:number}>(`WITH pending AS (
        SELECT id,status FROM ${queue} WHERE status IN ('queued','submitting','unknown') AND ${target.constraint}
      ), stopped AS (
        UPDATE ${queue} q SET status=CASE WHEN p.status='queued' THEN 'cancelled' ELSE p.status END,
          next_at='infinity',reason='緊急停止' FROM pending p WHERE q.id=p.id RETURNING p.status
      )
      SELECT count(*) FILTER (WHERE status='submitting')::int AS in_flight,
        count(*) FILTER (WHERE status='queued')::int AS cancelled FROM stopped`,args)
      inFlight+=result.rows[0].in_flight
      cancelled+=result.rows[0].cancelled
    }
  }
  await audit(db,actor.tenant_id,storeId,actor.id,'delivery.'+(stopped?'stop':'resume'),id,reason,{level,inFlight,cancelled})
  return { stopped, revision: updated.rows[0].revision, in_flight: inFlight, cancelled }
}

async function processEvents(db: DB,cfg:Config,r:Route,google:ReturnType<typeof googleFromEnvironment>) {
  await lockDispatch(db,r.tenant_id)
  const c=await channel(db,r.id)
  if(c.disconnected_at) return
  const channelId=r.id
  await db.query("UPDATE interview_line_request SET state='expired',payload_box=NULL,resolved_at=now() WHERE channel_id=$1 AND state='pending' AND (expires_at<=now() OR EXISTS(SELECT 1 FROM interview_link_token t WHERE t.token_hash=interview_line_request.link_token_hash AND (t.revoked_at IS NOT NULL OR t.used_at IS NOT NULL OR t.expires_at<=now())))",[channelId])
  // Expired partial answers are erased even if the applicant never replies again.
  await db.query("UPDATE recruitment_intake_run SET stage='cancelled',answers_box=NULL WHERE channel_id=$1 AND expires_at<=now() AND stage NOT IN ('complete','cancelled')",[channelId])
  const { rows } = await db.query(`SELECT * FROM webhook_event WHERE channel_id=$1 AND processed_at IS NULL
    ORDER BY occurred_at,event_id LIMIT 100 FOR UPDATE SKIP LOCKED`,[channelId])
  for (const event of rows) {
    if (event.user_key && ['follow','refollow','unfollow'].includes(event.kind)) {
      await db.query(`INSERT INTO channel_relationship VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(channel_id,user_key) DO UPDATE SET event_at=excluded.event_at,following=excluded.following
        WHERE excluded.event_at>channel_relationship.event_at OR
          (excluded.event_at=channel_relationship.event_at AND excluded.following=false)`,
      [event.tenant_id,event.store_id,event.channel_id,event.user_key,event.occurred_at,event.kind!=='unfollow'])
    }
    // 接続前から友だちだった人には follow イベントが届かず、channel_relationship に行ができない。
    // user_key は source.type='user'（1対1）のイベントにだけ付くため、1対1のメッセージ・
    // postback・接続テスト文が届いた時点で、その人が友だちであることは確定する。
    // 行が無い場合に限って補完し、既存行は決して上書きしない（遅れて届いた古いメッセージで
    // ブロック済みの人を復活させない）。裏返しとして、unfollow 行があるのに再追加イベントを
    // 取りこぼした場合は自動では回復しない（既知の限界として許容する）。
    if (event.user_key && ['message','postback','test_link'].includes(event.kind)) {
      const inferred = await db.query(`INSERT INTO channel_relationship VALUES($1,$2,$3,$4,$5,true)
        ON CONFLICT(channel_id,user_key) DO NOTHING`,
      [event.tenant_id,event.store_id,event.channel_id,event.user_key,event.occurred_at])
      if (inferred.rowCount) await audit(db,event.tenant_id,event.store_id,null,
        'relationship.inferred',event.channel_id,null,
        {channel_id:event.channel_id,kind:event.kind,event_id:event.event_id})
    }
    if(event.kind==='postback'&&['interview_request_confirm','interview_request_reject'].includes(event.action)){
      await handleInterviewAction(db,cfg,c,event,google)
      await db.query('UPDATE webhook_event SET processed_at=now(),recipient_box=NULL,intake_phrase_box=NULL WHERE channel_id=$1 AND event_id=$2',[channelId,event.event_id])
      continue
    }
    if (event.kind==='postback'&&event.action==='interview_link'&&event.user_key&&event.recipient_box) {
      await tryIssueInterviewLink(db,cfg,c,event)
    }
    if (event.kind==='message'&&['interview_link','customer_link'].includes(event.action)&&event.user_key&&event.recipient_box&&
        await automationForScopedStore(db,cfg,c.store_id,c.tenant_id)&&Date.now()-+event.occurred_at<10*60000) {
      const store=await locationOf(db,c.store_id)
      if(store.auto_enabled&&store.auto_enabled_at&&+event.occurred_at>=+store.auto_enabled_at&&
        store.contract_active&&store.eligible_at&&channelTestReady(c)){
        if(event.action==='interview_link')await tryIssueInterviewLink(db,cfg,c,event)
        else await tryIssueCustomerLink(db,cfg,c,event)
      }
    }
    if (event.kind==='postback'&&event.action==='customer_link'&&event.user_key&&event.recipient_box) {
      await tryIssueCustomerLink(db,cfg,c,event)
    }
    await processCustomerWebhook(db,cfg,c,event)
    await processRecruitmentWebhook(db,cfg,c,event)
    await processIntake(db,cfg,c,event)
    if(event.user_key&&event.stop_signal==='all')await db.query(`UPDATE workflow_contact SET notices=false
      WHERE channel_id=$1 AND user_key=$2 AND notices_changed_at<=$3`,[c.id,event.user_key,event.occurred_at])
    await db.query('UPDATE webhook_event SET processed_at=now(),recipient_box=NULL,intake_phrase_box=NULL WHERE channel_id=$1 AND event_id=$2',
      [channelId,event.event_id])
  }
}

export async function processChannelEvents(pool:pg.Pool,cfg:Config,r:Route,google=googleFromEnvironment(cfg)) {
  await tx(pool,async db=>{
    await scope(db,r.tenant_id,r.store_id)
    await processEvents(db,cfg,r,google)
  })
}

// 面談予約リンク: リッチメニューの postback から予約リンクを発行する。
// 発行条件（友だち状態・機能フラグ・停止状態）は interviewLinkEligible で共通判定する。
// 兼用OAでも action=interview_link の postback からは発行する（フェーズ4: allowShared=true）。
async function tryIssueInterviewLink(db: DB,cfg:Config,c:Awaited<ReturnType<typeof channel>>,event:{
  event_id:string;generation:number;user_key:string|null;recipient_box:string|null;source_id:string|null
}) {
  if (!event.user_key) return
  if (!await interviewLinkEligible(db,cfg,c,event.generation,event.user_key,true)) return
  const user=unseal(cfg,'webhook:'+c.id+':'+event.event_id,event.recipient_box!)
  await issueInterviewLink(db,cfg,c,user,event.source_id ?? undefined)
}

// 顧客向けリンク: リッチメニューの postback から来店予約・設定用リンクを発行する（フェーズ3・項目3）。
// 発行条件は customerLinkEligible（友だち状態・機能フラグ・停止状態）で共通判定する。
// 兼用OAでも action=customer_link の postback からは発行する（フェーズ4: allowShared=true）。
async function tryIssueCustomerLink(db: DB,cfg:Config,c:Awaited<ReturnType<typeof channel>>,event:{
  event_id:string;generation:number;user_key:string|null;recipient_box:string|null;source_id:string|null
}) {
  if (!event.user_key) return
  if (!await customerLinkEligible(db,c,event.generation,event.user_key,true)) return
  const user=unseal(cfg,'webhook:'+c.id+':'+event.event_id,event.recipient_box!)
  await issueCustomerLink(db,cfg,c,user,event.source_id ?? undefined)
}

// フローD: シナリオのテスト送信に含まれる面談予約URLマーカーを、送信直前に受信者ごとの実URLへ置き換える。
// 発行はこの送信トランザクション内で行うため、トークンの3時間期限は送信時点から数えられる。
// ガードを満たさない場合は null を返し、呼び出し側は送信自体を取りやめる（マーカーやダミーURLは送らない）。
async function resolveScenarioInterviewLink(db: DB,cfg:Config,c:Awaited<ReturnType<typeof channel>>,
  job:{scenario_id:string|null;generation:number},message:string,user:string) {
  if (!job.scenario_id) return null
  const {rows:[sc]}=await db.query<{graph:{purpose?:string}}>('SELECT graph FROM scenario WHERE id=$1',[job.scenario_id])
  if (sc?.graph?.purpose!=='recruitment') return null
  if (!await interviewLinkEligible(db,cfg,c,job.generation,userKey(cfg,c,user),true)) return null
  const link=await issueInterviewLinkToken(db,cfg,c,user)
  await audit(db,c.tenant_id,c.store_id,null,'interview_link.issue',link.id,null,
    {channel_id:c.id,source:'scenario_test',scenario_id:job.scenario_id})
  const resolved=message.split(INTERVIEW_LINK_MARKER).join(link.url)
  return resolved.length<=5000?{body:resolved,url:link.url}:null
}

// フローD（顧客版）: シナリオのテスト送信に含まれる来店予約・設定URLマーカーを、送信直前に受信者ごとの実URLへ置き換える。
// 顧客シナリオは兼用OAにも配信できるため、発行ガードは兼用OAも許可する（allowShared=true）。
// ガードを満たさない場合は null を返し、呼び出し側は送信自体を取りやめる（面談側と同じ挙動）。
async function resolveScenarioCustomerLink(db: DB,cfg:Config,c:Awaited<ReturnType<typeof channel>>,
  job:{scenario_id:string|null;generation:number},message:string,user:string) {
  if (!job.scenario_id) return null
  const {rows:[sc]}=await db.query<{graph:{purpose?:string}}>('SELECT graph FROM scenario WHERE id=$1',[job.scenario_id])
  if (sc?.graph?.purpose!=='customer') return null
  if (!await customerLinkEligible(db,c,job.generation,userKey(cfg,c,user),true)) return null
  const link=await issueCustomerLinkToken(db,cfg,c,user)
  await audit(db,c.tenant_id,c.store_id,null,'customer_link.issue',link.id,null,
    {channel_id:c.id,source:'scenario_test',scenario_id:job.scenario_id})
  const resolved=message.split(CUSTOMER_LINK_MARKER).join(link.url)
  return resolved.length<=5000?{body:resolved,url:link.url}:null
}

async function sourceTestMessage(db:DB,cfg:Config,c:Awaited<ReturnType<typeof channel>>,job:{id:string;source_id:string;tester_id:string;generation:number;test_body:string|null},user:string){
  if(c.purpose!=='recruitment'||c.module_channel_id||!testDeliveryConfirmed(c)||!(await evidence(db,c)).send_accepted)return null
  const key=userKey(cfg,c,user)
  const {rowCount}=await db.query(`SELECT 1 FROM tester t JOIN workflow_source w ON w.id=$3 AND w.channel_id=t.channel_id AND w.store_id=t.store_id AND w.purpose='recruitment'
    JOIN store s ON s.id=w.store_id WHERE ${sourceTestProof} AND t.id=$4 AND t.user_key=$5 AND w.active AND s.sources_enabled`,[c.id,c.generation,job.source_id,job.tester_id,key])
  if(!rowCount||!await automaticRelationshipReady(db,c,key)||!await interviewLinkEligible(db,cfg,c,job.generation,key))return null
  if(job.test_body)return unseal(cfg,'test-body:'+job.id,job.test_body)
  const link=await issueInterviewLinkToken(db,cfg,c,user,job.source_id)
  const body='【Night PRO LINE 流入経路テスト】\nこれは検証専用です。リンクを開くと流入分析に記録されます（来店不要）。\n'+link.url
  await db.query('UPDATE test_send SET test_body=$2 WHERE id=$1',[job.id,seal(cfg,'test-body:'+job.id,body)])
  await audit(db,c.tenant_id,c.store_id,null,'source.test.link',job.source_id,null,{job:job.id,link:link.id})
  return body
}

async function sendCandidate(db: DB, r: Route, id?: string, probeOnly=false) {
  const { rows: [job] } = await db.query(`SELECT j.*, p.revision AS probe_revision,p.failure AS probe_failure,t.recipient,t.code_hash,t.user_key,t.expires_at,t.verified_at,
    s.stopped AS store_stopped,s.monthly_limit,s.notification_reserve_percent,f.disabled_at,
    (f.role='admin' OR (f.role='manager' AND f.agency_staff AND EXISTS(SELECT 1 FROM store_grant g
      WHERE g.store_id=j.store_id AND g.staff_id=j.actor_id))) AS may_send,
    n.stopped AS tenant_stopped,
    (j.scenario_id IS NOT NULL AND (q.id IS NULL OR q.stopped OR q.revision<>j.scenario_revision OR q.channel_id<>j.channel_id))
      AS scenario_unavailable,
    EXISTS(SELECT 1 FROM channel_relationship WHERE channel_id=$1 AND user_key=t.user_key
      AND following=false) AS blocked,
    coalesce((SELECT e.kind='unfollow' FROM webhook_event e
      WHERE e.channel_id=$1 AND e.user_key=t.user_key AND e.kind IN ('follow','refollow','unfollow')
      ORDER BY e.occurred_at DESC, (e.kind='unfollow') DESC LIMIT 1),false) AS pending_block
    FROM test_send j JOIN tester t ON t.id=j.tester_id JOIN store s ON s.id=j.store_id
    LEFT JOIN line_probe p ON p.id=j.id
    JOIN staff f ON f.id=j.actor_id JOIN tenant n ON n.id=j.tenant_id
    LEFT JOIN scenario q ON q.id=j.scenario_id
    WHERE j.channel_id=$1 AND (NOT $3::boolean OR p.id IS NOT NULL) AND ($2::uuid IS NULL OR j.id=$2) AND j.status IN ('queued','unknown','submitting')
      AND ($2 IS NOT NULL OR j.next_at<=now() OR (j.status='submitting' AND j.attempted_at<now()-interval '45 seconds'))
    ORDER BY j.next_at LIMIT 1 FOR UPDATE OF j SKIP LOCKED`,[r.id,id ?? null,probeOnly])
  return job
}

function mustHold(c: Awaited<ReturnType<typeof channel>>, job: NonNullable<Awaited<ReturnType<typeof sendCandidate>>>) {
  const expired = new Date(job.expires_at).getTime() <= Date.now()
  const interrupted = job.next_at === Infinity
  return (job.probe_revision!=null&&(job.probe_failure||job.probe_revision!==c.revision)) || expired || interrupted || c.stopped || job.store_stopped || job.tenant_stopped || job.blocked || job.pending_block || job.disabled_at
    || job.scenario_unavailable || !job.may_send || !channelTestReady(c)
    || c.generation !== job.generation
}

async function claim(db: DB, r: Route,probeOnly:boolean) {
  await lockDispatch(db,r.tenant_id)
  const c = await channel(db,r.id)
  const job = await sendCandidate(db,r,undefined,probeOnly)
  if (!job) return
  const wasAttempted = job.attempt > 0
  if (mustHold(c,job) || job.attempt >= 3) {
    if(job.probe_revision!=null&&(job.blocked||job.pending_block))await db.query("UPDATE line_probe SET failure='blocked' WHERE id=$1",[job.id])
    await db.query(`UPDATE test_send SET status=$2,next_at='infinity' WHERE id=$1`,
      [job.id,wasAttempted ? 'unknown' : 'cancelled'])
    return
  }
  const { rows: [attempt] } = await db.query(`UPDATE test_send SET status='submitting',attempt=attempt+1,
    attempted_at=clock_timestamp(),next_at=now()+interval '45 seconds' WHERE id=$1 RETURNING attempt`,[job.id])
  return { c, job, attempt: attempt.attempt }
}

// A sweep may have already loaded a route when its store goes into the trash.
// Do not interrupt other stores, and never retry a partially executed delivery.
async function whileStoreActive(pool:pg.Pool,r:Route,work:()=>Promise<unknown>){
  try{await work()}catch(error){
    if(error instanceof Fault && error.code==='NOT_FOUND' && (await pool.query('SELECT 1 FROM store_archive WHERE tenant_id=$1 AND store_id=$2',[r.tenant_id,r.store_id])).rowCount)return
    throw error
  }
}

export async function workOnce(pool: pg.Pool, cfg: Config, api: LineAPI,google=googleFromEnvironment(cfg)) {
  await expireCalendarRequests(pool)
  const { rows } = await poolLookup<Route>(pool, 'channels')
  for (const r of rows) await whileStoreActive(pool,r,async()=>{
    // Retain Google synchronization of existing bookings after LINE is disconnected.
    if(r.disconnected_at){await runGoogleSync(pool,google,r);return}
    const storeCfg={...cfg,automation:await automationForRoute(pool,cfg,r.store_id,r.tenant_id)}
    if (r.module_channel_id && (!cfg.external || r.module_channel_id!==cfg.lineModule?.id)) return
    await processChannelEvents(pool,cfg,r,google)
    await runAutomation(pool,storeCfg,api,r)
    const recruitmentProgress=await runRecruitmentAutomation(pool,storeCfg,api,r)
    await deliverCampaign(pool,storeCfg,api,r)
    await updateRichMenu(pool,storeCfg,api,r)
    await runGoogleSync(pool,google,r)
    await deliverService(pool,storeCfg,api,r)
    // A small bounded batch keeps recruitment scenarios moving, without
    // delaying LINE inbox replies and booking notices or spinning when idle.
    const finishRecruitmentBefore=Date.now()+12000
    if(recruitmentProgress)for(let i=0;i<4&&Date.now()<finishRecruitmentBefore;i++){if(!await runRecruitmentAutomation(pool,storeCfg,api,r))break}
    await sendOneTest(pool,cfg,api,r,false)
  })
  // Slot maintenance follows LINE processing so a calendar API delay cannot
  // delay messages for the remaining channels in this sweep.
  if(cfg.holidayRefresh){
    try{await refreshJapanHolidays(pool)}catch(error){console.warn(JSON.stringify({severity:'WARNING',event:'japan_holiday_catalog_failed',reason:'database_unavailable'}))}
  }
  for(const r of rows)if(!r.disconnected_at)await whileStoreActive(pool,r,()=>maintainInterviewRecurrence(pool,cfg,r,google))
}


export async function sendOneTest(pool:pg.Pool,cfg:Config,api:LineAPI,r:Route,probeOnly:boolean){
    if (!cfg.external) return
    const pending = await tx(pool, async db => { await scope(db,r.tenant_id,r.store_id); return claim(db,r,probeOnly) })
    if (!pending) return
    const { c, job, attempt } = pending
    if (r.module_channel_id) {
      const credentials=channelCredentials(cfg,c)
      if ('module' in credentials) await api.modules.headers(credentials.module,credentials.bot).catch(()=>undefined)
    }
    // Preserve legacy connection tests, but prevent test pushes from consuming
    // protected capacity in automatic mode or once a reserve has been enabled.
    const checkBudget=job.monthly_limit===null||job.notification_reserve_percent>0
    let testQuota:import('./line.js').LineQuota|null=null
    if(checkBudget)try{testQuota=await api.quota(channelCredentials(cfg,c))}catch{/* fail closed */}
    // Persist the attempt first. Start the call while holding the same lock as stop;
    // release the lock without waiting for LINE's response.
    const submission = await tx(pool,async db=>{
      await scope(db,r.tenant_id,r.store_id)
      await lockDispatch(db,r.tenant_id)
      const fresh = await channel(db,r.id)
      const current = await sendCandidate(db,r,job.id)
      if (!current || current.status !== 'submitting' || current.attempt !== attempt) return
      if (mustHold(fresh,current)) {
        if(current.probe_revision!=null)await db.query("UPDATE line_probe SET failure=coalesce(failure,$2) WHERE id=$1",
          [job.id,current.blocked||current.pending_block?'blocked':'cancelled'])
        await db.query(`UPDATE test_send SET status=$2,next_at='infinity' WHERE id=$1`,
          [job.id,attempt===1 ? 'cancelled' : 'unknown'])
        return
      }
      if(current.monthly_limit===null||current.notification_reserve_percent>0){
        const reason=await messageBudget(db,await locationOf(db,r.store_id),null,undefined,job.id,{channel:r.id,quota:testQuota})
        if(reason){
          await db.query("UPDATE test_send SET status=$2,next_at='infinity' WHERE id=$1",[job.id,attempt===1?'cancelled':'unknown'])
          if(current.probe_revision!=null)await db.query("UPDATE line_probe SET failure=$2 WHERE id=$1",[job.id,reason])
          await audit(db,r.tenant_id,r.store_id,null,'test.budget_held',job.id,reason)
          return
        }
      }
      if(current.tag_test_guard&&!await tagTestFacts(db,fresh,current.user_key,current.tag_test_guard,current.verified_at)){
        await db.query(`UPDATE test_send SET status=$2,next_at='infinity' WHERE id=$1`,[job.id,attempt===1?'cancelled':'unknown'])
        await audit(db,r.tenant_id,r.store_id,null,'scenario.tag_test_held',job.id,null,{channel_id:r.id})
        return
      }
      const to = unseal(cfg,'tester:' + current.code_hash,current.recipient)
      const richLinks:Record<string,string>={}
      let message = current.test_body ? unseal(cfg,'test-body:' + job.id,current.test_body) : undefined
      if(current.source_id){
        const body=await sourceTestMessage(db,cfg,fresh,current,to)
        if(!body){await db.query(`UPDATE test_send SET status=$2,next_at='infinity' WHERE id=$1`,[job.id,attempt===1?'cancelled':'unknown']);return}
        message=body
      }
      if (message?.includes(INTERVIEW_LINK_MARKER)) {
        // 面談予約URLは送信直前に受信者ごとに発行する。条件を満たさない場合はURLを送らず送信を取りやめる。
        const resolved = await resolveScenarioInterviewLink(db,cfg,fresh,current,message,to)
        if (!resolved) {
          await db.query(`UPDATE test_send SET status=$2,next_at='infinity' WHERE id=$1`,
            [job.id,attempt===1?'cancelled':'unknown'])
          await audit(db,r.tenant_id,r.store_id,null,'interview_link.scenario_held',job.id,null,{channel_id:r.id})
          return
        }
        message = resolved.body
        richLinks[INTERVIEW_LINK_MARKER]=resolved.url
      }
      if (message?.includes(CUSTOMER_LINK_MARKER)) {
        // 来店予約・設定URLも送信直前に受信者ごとに発行する。条件を満たさない場合はURLを送らず送信を取りやめる。
        const resolved = await resolveScenarioCustomerLink(db,cfg,fresh,current,message,to)
        if (!resolved) {
          await db.query(`UPDATE test_send SET status=$2,next_at='infinity' WHERE id=$1`,
            [job.id,attempt===1?'cancelled':'unknown'])
          await audit(db,r.tenant_id,r.store_id,null,'customer_link.scenario_held',job.id,null,{channel_id:r.id})
          return
        }
        message = resolved.body
        richLinks[CUSTOMER_LINK_MARKER]=resolved.url
      }
      let richFormat
      try{richFormat=resolveRichButtons(current.test_rich_box?JSON.parse(unseal(cfg,'test-rich:'+job.id,current.test_rich_box)):undefined,richLinks)}catch{
        await db.query(`UPDATE test_send SET status=$2,next_at='infinity' WHERE id=$1`,[job.id,attempt===1?'cancelled':'unknown'])
        await audit(db,r.tenant_id,r.store_id,null,'scenario.rich_test_held',job.id,null,{channel_id:r.id})
        return
      }
      return { promise: api.push(channelCredentials(cfg,fresh),to,job.id,message,richFormat,undefined,undefined,current.probe_revision!=null?probeReceipt(cfg,job.id):undefined)
        .catch(()=>({ status:'unknown',requestId:null,authError:false })) }
    })
    if (!submission) return
    const result = await submission.promise
    await tx(pool,async db => {
      await scope(db,r.tenant_id,r.store_id)
      if (result.authError||job.probe_revision!=null) await lockDispatch(db,r.tenant_id)
      const updated = await db.query(`UPDATE test_send SET status=$3,line_request_id=$4,
        next_at=CASE WHEN next_at='infinity' OR $3<>'unknown' OR attempt>=3 THEN 'infinity'
          ELSE now()+interval '1 minute' END WHERE id=$1 AND attempt=$2 AND status='submitting' RETURNING id`,
        [job.id,attempt,result.status,result.requestId])
      if (!updated.rowCount) return
      if(job.probe_revision!=null){
        if(result.status==='accepted')await finishProbe(db,await channel(db,r.id),job.id)
        else if(result.status==='failed')await db.query("UPDATE line_probe SET failure=$2 WHERE id=$1",
          [job.id,result.authError?'token_rejected':('statusCode' in result&&result.statusCode===429?'busy':'failed')])
      }
      if (result.authError&&job.probe_revision==null) {
        await db.query(`UPDATE channel SET checks=checks-$3::text[],
          revision=revision+1 WHERE id=$1 AND generation=$2`,
        [c.id,c.generation,c.module_channel_id?['token_verified','webhook_verified','delivery_confirmed']:['token_verified','webhook_verified']])
      }
      await audit(db,r.tenant_id,r.store_id,null,'line.test_' + result.status,job.id)
    })
}
