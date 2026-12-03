import type pg from 'pg'
import { z } from 'zod'
import {
  audit, digest, Fault, keyed, missing, newId, opaque, route, scope, token, tx,
  type Config, type DB,
} from './core.js'
import { channel, userKey, type Channel } from './line.js'
import { lockDispatch } from './dispatch-lock.js'
import { requireFeature, storeFeatures } from './store-features.js'
import { locationOf } from './automation.js'
import type { WorkflowSubject } from './forms.js'
import { rememberContact } from './rich-menus.js'
import { queueService } from './service-delivery.js'
import { recordSource } from './sources.js'
import {readApplicantAge} from './recruitment-age.js'
import {matchesIntakeAgeGate,type IntakeSettings} from '../public/studio/interview-intake-template.mjs'

// D2: トークン有効期限は24時間。D3: 引換後のセッション有効期限は2時間。
export const LINK_TOKEN_TTL_SECONDS = 24 * 3600
export const LINK_SESSION_TTL_SECONDS = 2 * 3600

// シナリオ本文の差し込み変数。テスト送信では本文にこのマーカーを残して封緘し、
// 送信直前に受信者ごとの実URLへ置き換える（発行は送信時点＝期限は送信から24時間）。
export const INTERVIEW_LINK_MARKER = '{{interview_link}}'

export const redeemInput = z.strictObject({ token: opaque })

const linkInvalid = () => new Fault(401, 'LINK_INVALID',
  'この予約URLは無効です。LINEのトーク画面メニューから再度「面談予約」をタップしてください。')
const linkUsed = () => new Fault(410, 'LINK_USED',
  'この予約URLはすでに予約が完了しています。予約の確認・変更は、LINEにお送りした確定通知のURLから行えます。')
const linkExpired = () => new Fault(410, 'LINK_EXPIRED',
  'この予約URLは有効期限が切れています。LINEのトーク画面メニューから再度「面談予約」をタップしてください。')

export const interviewLinkUrl = (cfg: Config, connection: string, raw: string) =>
  cfg.origin + '/reserve/' + connection + '?t=' + raw

const subjectFor = (c: Channel, applicantKey: string): WorkflowSubject => ({
  tenant_id: c.tenant_id, store_id: c.store_id, channel_id: c.id, purpose: 'recruitment', subject: applicantKey,
})

type CreatedLink = { id: string; raw: string; url: string; expires: Date }

// 未使用リンクは応募者ごとに常に1本だけ生かす（再発行で旧リンクを失効させる）。
async function createLinkToken(db: DB, cfg: Config, c: Channel, identity: {
  user_key: string; applicant_key: string; booking_id?: string; source_id?: string
}): Promise<CreatedLink> {
  await db.query(`UPDATE interview_link_token SET revoked_at=now()
    WHERE channel_id=$1 AND applicant_key=$2 AND used_at IS NULL AND revoked_at IS NULL`,
    [c.id, identity.applicant_key])
  const raw = token()
  const id = newId()
  const expires = new Date(Date.now() + LINK_TOKEN_TTL_SECONDS * 1000)
  await db.query(`INSERT INTO interview_link_token
    (id,token_hash,tenant_id,store_id,channel_id,generation,user_key,applicant_key,booking_id,expires_at,source_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [id, digest(raw), c.tenant_id, c.store_id, c.id, c.generation, identity.user_key,
      identity.applicant_key, identity.booking_id ?? null, expires, identity.source_id ?? null])
  return { id, raw, url: interviewLinkUrl(cfg, c.id, raw), expires }
}

// 発行ガード: postback 経路（フローA）とシナリオ経路（フローD）で共通。
// 採用専用OA・友だち状態・機能フラグ・停止状態・世代一致をすべて満たす場合のみ true。
// 兼用OAでの発行も全経路で allowShared=true を渡す（用途の振り分けは、postback では
// action=interview_link、シナリオではシナリオ自体の purpose='recruitment' が担う）。
// 2026-11-19 の実LINE検収で、兼用OAのシナリオ経路だけが発行できず送信が取り消される
// 問題が判明したため、顧客リンク側のシナリオ経路（allowShared=true）と揃えた。
export async function interviewLinkEligible(db: DB, cfg: Config, c: Channel, generation: number, userKeyValue: string,
  allowShared = false) {
  const purposeOk = c.purpose === 'recruitment' || (allowShared && c.purpose === 'shared')
  if (!purposeOk || c.stopped || generation !== c.generation) return false
  const features = await storeFeatures(db, c.store_id)
  if (!features.interviews_enabled || !features.token_interviews_enabled) return false
  const { rows: [rel] } = await db.query<{ following: boolean }>(
    'SELECT following FROM channel_relationship WHERE channel_id=$1 AND user_key=$2', [c.id, userKeyValue])
  if (!rel?.following) return false
  const { rows: [latest] } = await db.query<{ kind: string }>(`SELECT kind FROM webhook_event
    WHERE channel_id=$1 AND user_key=$2 AND kind IN ('follow','refollow','unfollow')
    ORDER BY occurred_at DESC,(kind='unfollow') DESC LIMIT 1`, [c.id, userKeyValue])
  if (latest?.kind === 'unfollow') return false
  const location = await locationOf(db, c.store_id)
  if (location.stopped || location.tenant_stopped) return false
  // A published chat intake requires an actual, unambiguous age response.
  // Menu/keyword and automatic reissue paths must not bypass its age check.
  // Existing confirmed appointments can always use their management links.
  if(c.purpose==='recruitment'){
    const {rows:[intake]}=await db.query<{form_id:string;age_gate:IntakeSettings['ageGate']|null}>(`SELECT form_id,live->'ageGate' AS age_gate
      FROM recruitment_intake WHERE channel_id=$1 AND live IS NOT NULL`,[c.id])
    if(intake){
      const {rows:[contact]}=await db.query<{subject:string;booked:boolean}>(`SELECT w.subject,
        EXISTS(SELECT 1 FROM interview_booking b JOIN interview_slot s ON s.id=b.slot_id WHERE b.channel_id=w.channel_id
          AND b.applicant_key=w.subject AND b.status='confirmed' AND s.starts_at>now()) AS booked
        FROM workflow_contact w WHERE w.channel_id=$1 AND w.user_key=$2 AND w.purpose='recruitment'`,[c.id,userKeyValue])
      if(!contact)return false
      if(!contact.booked){
        const age=await readApplicantAge(db,cfg,{tenant_id:c.tenant_id,store_id:c.store_id,channel_id:c.id,applicant_key:contact.subject},intake.form_id)
        if(age===null||intake.age_gate&&!matchesIntakeAgeGate(intake.age_gate,age))return false
      }
    }
  }
  return true
}

// 発行の共通部品: 宛先を登録し、未使用の旧リンクを失効させて新しいトークンを1本作る。
// 送信（Pushのキュー投入や本文への差し込み）と監査は呼び出し側が行う。
// sourceId は流入分析用（項目4）: postback に含まれていた流入元をトークンへ引き継ぐ。
export async function issueInterviewLinkToken(db: DB, cfg: Config, c: Channel, user: string, sourceId?: string) {
  const applicantKey = keyed(cfg, 'interview:' + c.id + ':' + user)
  const subject = subjectFor(c, applicantKey)
  await rememberContact(db, cfg, c, user, subject)
  const {rows:[active]}=await db.query<{id:string}>(`SELECT b.id FROM interview_booking b JOIN interview_slot s ON s.id=b.slot_id
    WHERE b.channel_id=$1 AND b.applicant_key=$2 AND b.status='confirmed' AND s.starts_at>now()`,[c.id,applicantKey])
  return createLinkToken(db, cfg, c, { user_key: userKey(cfg, c, user), applicant_key: applicantKey, source_id: sourceId,booking_id:active?.id })
}

// フローA: リッチメニューの postback を受けたワーカーから呼ぶ。呼び出し側のトランザクション内で実行する。
export async function issueInterviewLink(db: DB, cfg: Config, c: Channel, user: string, sourceId?: string) {
  const applicantKey = keyed(cfg, 'interview:' + c.id + ':' + user)
  const subject = subjectFor(c, applicantKey)
  // Repeated taps do not revoke a link or send another notification within one minute.
  const recent=await db.query(`SELECT 1 FROM interview_link_token WHERE channel_id=$1 AND applicant_key=$2 AND created_at>now()-interval '1 minute'`,[c.id,applicantKey])
  if(recent.rowCount)return
  const link = await issueInterviewLinkToken(db, cfg, c, user, sourceId)
  const body = '面談予約のご案内です。下記のURLから日時を選び、LINEの確認ボタンを押すと確定します。予約済みの場合は変更・取消に進めます（有効期限: 発行から24時間）。\n' + link.url
  await queueService(db, cfg, subject, {
    kind: 'interview_link', object: link.id, revision: 1, due: new Date(), expiry: link.expires, body,
  })
  await audit(db, c.tenant_id, c.store_id, null, 'interview_link.issue', link.id, null, { channel_id: c.id })
  return link
}

// D4: 予約確定時に、変更・取消用の新しいリンクを発行してURLだけ返す（送信は確定通知に同梱）。
export async function issueManageInterviewLink(db: DB, cfg: Config, identity: WorkflowSubject, bookingId: string) {
  const { rows: [contact] } = await db.query<{ user_key: string }>(
    'SELECT user_key FROM workflow_contact WHERE channel_id=$1 AND purpose=$2 AND subject=$3',
    [identity.channel_id, identity.purpose, identity.subject])
  if (!contact) return undefined
  const c = await channel(db, identity.channel_id)
  const link = await createLinkToken(db, cfg, c, {
    user_key: contact.user_key, applicant_key: identity.subject, booking_id: bookingId,
  })
  await audit(db, identity.tenant_id, identity.store_id, null, 'interview_link.issue_manage', link.id, null,
    { channel_id: identity.channel_id, booking_id: bookingId })
  return link.url
}

// フローB: リンクの引換。検証して interview_session(audience='token') を発行し、Cookie文字列を返す。
export async function redeemInterviewLink(pool: pg.Pool, cfg: Config, connection: string, input: unknown) {
  const parsed = redeemInput.safeParse(input)
  if (!parsed.success) throw linkInvalid()
  const raw = parsed.data.token
  const cookie = await tx(pool, async db => {
    const target = await route(db, connection)
    await scope(db, target.tenant_id, target.store_id)
    await lockDispatch(db, target.tenant_id)
    const c = await channel(db, target.id)
    if (c.purpose === 'customer') throw missing()
    await requireFeature(db, c.store_id, 'interviews_enabled')
    await requireFeature(db, c.store_id, 'token_interviews_enabled')
    if (c.stopped) throw linkInvalid()
    const { rows: [row] } = await db.query<{
      id: string; generation: number; applicant_key: string; expires_at: Date;
      used_at: Date | null; revoked_at: Date | null; source_id: string | null
    }>('SELECT * FROM interview_link_token WHERE token_hash=$1 AND channel_id=$2', [digest(raw), c.id])
    if (!row || row.revoked_at) throw linkInvalid()
    if (row.used_at) throw linkUsed()
    if (+row.expires_at <= Date.now()) throw linkExpired()
    if (row.generation !== c.generation) throw linkInvalid()
    // 流入元の帰属は、本人確認が成立した時点で記録する（項目4）。
    await recordSource(db, subjectFor(c, row.applicant_key), row.source_id ?? undefined)
    // 転送先がリンクを開いても本人のブラウザーを追い出さない。確定はLINE本人に限定する。
    // Browser sessions cannot confirm a reservation; re-opening does not invalidate another browser.
    const session = token()
    await db.query(`INSERT INTO interview_session
      (token_hash,tenant_id,store_id,channel_id,generation,applicant_key,expires_at,audience,link_token_hash)
      VALUES($1,$2,$3,$4,$5,$6,now()+$7*interval '1 second','token',$8)`,
      [digest(session), c.tenant_id, c.store_id, c.id, c.generation, row.applicant_key,
        Math.min(LINK_SESSION_TTL_SECONDS,Math.max(1,Math.floor((+row.expires_at-Date.now())/1000))), digest(raw)])
    await db.query('UPDATE interview_link_token SET redeemed_at=now() WHERE token_hash=$1', [digest(raw)])
    await db.query('DELETE FROM interview_session WHERE channel_id=$1 AND expires_at<=now()', [c.id])
    await audit(db, c.tenant_id, c.store_id, null, 'interview_link.redeem', row.id, null, { channel_id: c.id })
    const secure = cfg.external ? '; Secure' : ''
    return `night_interview=${c.id}.${session}; Path=/api/v1/interview/; HttpOnly; SameSite=Strict; Max-Age=${LINK_SESSION_TTL_SECONDS}${secure}`
  })
  return cookie
}
