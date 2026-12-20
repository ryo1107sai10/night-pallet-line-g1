SET LOCAL search_path TO night,pg_catalog;
-- Separate from password recovery. No changes to existing accounts, sessions or grants.
CREATE TABLE master_factor_setup (
  tenant_id uuid NOT NULL,
  staff_id uuid NOT NULL,
  link_id uuid NOT NULL DEFAULT gen_random_uuid(),
  purpose text NOT NULL CHECK (purpose IN ('enable','replace')),
  token_hash text UNIQUE,
  expires_at timestamptz NOT NULL,
  attempts int NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 6),
  challenge_hash text,
  verify_until timestamptz,
  secret text,
  verified_step bigint,
  PRIMARY KEY (tenant_id,staff_id),
  FOREIGN KEY (tenant_id,staff_id) REFERENCES staff(tenant_id,id),
  CHECK ((token_hash IS NULL)=(verified_step IS NOT NULL)),
  CHECK (verified_step IS NULL OR (secret IS NOT NULL AND purpose='enable'))
);
ALTER TABLE master_factor_setup ENABLE ROW LEVEL SECURITY;
ALTER TABLE master_factor_setup FORCE ROW LEVEL SECURITY;
CREATE POLICY factor_scope ON master_factor_setup USING (tenant_id=scope_tenant());
CREATE POLICY factor_issue ON master_factor_setup AS RESTRICTIVE FOR INSERT WITH CHECK (
  expires_at>now() AND expires_at<=statement_timestamp()+interval '24 hours'
  AND token_hash IS NOT NULL AND secret IS NULL AND attempts=0
  AND EXISTS (
    SELECT 1 FROM platform_master p
    JOIN tenant_master m ON m.tenant_id=master_factor_setup.tenant_id
    JOIN staff f ON f.tenant_id=m.tenant_id AND f.id=master_factor_setup.staff_id
    JOIN tenant t ON t.id=m.tenant_id
    WHERE p.staff_id::text=current_setting('night.platform_principal',true)
      AND (p.agency_id=t.id OR EXISTS (SELECT 1 FROM platform_registration r
        WHERE r.tenant_id=t.id AND r.supervisor_tenant_id=p.tenant_id))
      AND NOT t.supervisor_only AND f.role='admin' AND NOT f.platform_actor
      AND f.disabled_at IS NULL AND f.password_hash IS NOT NULL
      AND f.id IN (m.staff_id,m.co_staff_id,m.third_staff_id)
  )
);
