import type pg from 'pg'
import QRCode from 'qrcode'
import {z} from 'zod'
import {gate,otp} from './auth.js'
import {type Config,Fault,digest,opaque,scope,tx,unseal} from './core.js'
export const agencyEnrollmentPath='/master/enrollment/'
export const agencyEnrollmentInput=z.strictObject({invite:opaque})
const invalid=()=>new Fault(400,'INVITE_UNAVAILABLE','招待リンクは無効または期限切れです。発行した管理者に連絡してください。')
export async function readAgencyEnrollment(pool:pg.Pool,cfg:Config,raw:string,ip:string){
  await gate(pool,cfg,'agency-enrollment-ip:'+ip,25)
  await gate(pool,cfg,'agency-enrollment-token:'+raw,10)
  return tx(pool,async db=>{
    const hash=digest(raw),{rows:[directory]}=await db.query<{tenant_id:string}>('SELECT tenant_id FROM invite_route WHERE token_hash=$1',[hash])
    if(!directory)throw invalid()
    await scope(db,directory.tenant_id)
    const {rows:[staff]}=await db.query<{id:string;email:string;totp_secret:string;slug:string;legal_name:string;role:string;expires_at:Date;mfa_required:boolean;requires_approval:boolean}>(`SELECT f.id,f.email,f.totp_secret,t.slug,t.legal_name,f.role,i.expires_at,
      CASE WHEN f.role='admin' AND t.agency_master_password_only THEN false ELSE f.mfa_required END AS mfa_required,
      (f.role='admin' AND NOT EXISTS(SELECT 1 FROM tenant_master m WHERE m.tenant_id=f.tenant_id AND f.id IN (m.staff_id,m.co_staff_id,m.third_staff_id))) AS requires_approval
      FROM invite i
      JOIN staff f ON (i.tenant_id,i.staff_id)=(f.tenant_id,f.id) JOIN tenant t ON t.id=f.tenant_id
      LEFT JOIN agency_master_pair p ON p.tenant_id=f.tenant_id AND f.id IN (p.first_staff_id,p.second_staff_id,p.third_staff_id)
      WHERE i.token_hash=$1 AND i.expires_at>now() AND f.password_hash IS NULL AND f.disabled_at IS NULL
      AND NOT f.platform_actor AND NOT t.supervisor_only
      AND (t.agency_operations_only OR EXISTS(SELECT 1 FROM platform_master g WHERE g.agency_id=t.id)
        OR EXISTS(SELECT 1 FROM platform_registration r WHERE r.tenant_id=t.id))
      AND ((f.role='admin' AND ((p.id IS NOT NULL AND f.agency_staff AND f.mfa_required=p.mfa_required)
        OR EXISTS(SELECT 1 FROM tenant_master m WHERE m.tenant_id=f.tenant_id AND f.id IN (m.staff_id,m.co_staff_id,m.third_staff_id,m.pending_staff_id))))
        OR (f.role<>'admin' AND f.agency_staff))`,[hash])
    if(!staff)throw invalid()
    const info={login_id:staff.slug,company_name:staff.legal_name,email:staff.email,role:staff.role,expires_at:staff.expires_at,
      mfa_required:staff.mfa_required,requires_approval:staff.requires_approval,login_path:staff.role==='admin'?'/master/':'/staff/'}
    if(!staff.mfa_required)return info
    const setup=unseal(cfg,'totp:'+staff.id,staff.totp_secret)
    return {...info,setup_key:setup,qr:await QRCode.toDataURL(otp(setup,staff.email).toString(),{width:240,margin:2})}
  })
}
