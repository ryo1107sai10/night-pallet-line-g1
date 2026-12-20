SET LOCAL search_path TO night,pg_catalog;

-- This independent reference identifies the link being replaced or revoked.
-- Never expose the credential or its hash in a membership list.
ALTER TABLE master_password_reset ADD COLUMN link_id uuid NOT NULL DEFAULT gen_random_uuid();

-- Keep bearer hashes inaccessible for writing to normal staff. Only the
-- supervisor of this company may insert, and only for a current master.
DROP POLICY master_password_reset_scope ON master_password_reset;
CREATE POLICY reset_owner ON master_password_reset FOR ALL TO CURRENT_USER
  USING (tenant_id=scope_tenant());
CREATE POLICY reset_read ON master_password_reset FOR SELECT USING (tenant_id=scope_tenant());
CREATE POLICY reset_consume ON master_password_reset FOR DELETE USING (tenant_id=scope_tenant());
CREATE POLICY reset_attempt ON master_password_reset FOR UPDATE USING (tenant_id=scope_tenant());
CREATE POLICY reset_supervisor ON master_password_reset FOR INSERT WITH CHECK (
  tenant_id=scope_tenant() AND attempts=0
  AND expires_at>now() AND expires_at<=statement_timestamp()+interval '30 minutes'
  AND EXISTS (
    SELECT 1 FROM platform_master p
    JOIN tenant_master m ON m.tenant_id=master_password_reset.tenant_id
    JOIN tenant t ON t.id=m.tenant_id
    JOIN staff f ON f.tenant_id=t.id AND f.id=master_password_reset.staff_id
    WHERE p.staff_id::text=current_setting('night.platform_principal',true)
      AND (p.agency_id=t.id OR (t.agency_operations_only AND EXISTS (
        SELECT 1 FROM platform_registration r WHERE r.tenant_id=t.id AND r.supervisor_tenant_id=p.tenant_id
      )))
      AND NOT t.supervisor_only AND f.role='admin' AND NOT f.platform_actor
      AND f.disabled_at IS NULL AND f.password_hash IS NOT NULL
      AND f.id IN (m.staff_id,m.co_staff_id,m.third_staff_id)
  )
);

CREATE INDEX audit_master_reset_history ON audit (tenant_id,object_id,id DESC)
  WHERE operation IN ('auth.master_recovery.issued','auth.master_recovery.revoked','auth.master_recovery.completed');
