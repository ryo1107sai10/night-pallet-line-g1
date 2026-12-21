SET LOCAL search_path TO night,pg_catalog;
SET LOCAL lock_timeout TO '4s';

-- Like channel_route, this is a pre-auth routing index. No names or credentials.
-- Retain the store and its dependent records, including the original LINE binding.
CREATE TABLE store_archive (
  store_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,store_id) REFERENCES store(tenant_id,id)
);
ALTER TABLE store_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_archive FORCE ROW LEVEL SECURITY;
CREATE POLICY archive_index ON store_archive FOR SELECT USING (true);
CREATE POLICY archive_supervisor ON store_archive FOR ALL USING (
  tenant_id=scope_tenant() AND store_id=scope_store() AND EXISTS (
    SELECT 1 FROM platform_master p
    WHERE p.staff_id::text=current_setting('night.platform_principal',true)
      AND (p.agency_id=store_archive.tenant_id OR EXISTS (
        SELECT 1 FROM platform_registration r WHERE r.tenant_id=store_archive.tenant_id
          AND r.supervisor_tenant_id=p.tenant_id
      ))
  )
);
-- Preserve the tenant and store scope guards. Only the supervisor trash view
-- can opt in to reading archived stores, within the already-authorized tenant.
CREATE POLICY active_store ON store AS RESTRICTIVE USING (
  NOT EXISTS (SELECT 1 FROM store_archive a WHERE a.store_id=store.id)
  OR (tenant_id::text=current_setting('night.trash_scope',true)
      AND EXISTS (SELECT 1 FROM platform_master p WHERE p.staff_id::text=current_setting('night.platform_principal',true)))
);
CREATE POLICY active_grant ON store_grant AS RESTRICTIVE FOR SELECT USING (
  NOT EXISTS (SELECT 1 FROM store_archive a WHERE a.store_id=store_grant.store_id)
);
-- Webhooks, public links and worker sweeps resolve routes before tenant scoping.
ALTER TABLE channel_route ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_route FORCE ROW LEVEL SECURITY;
CREATE POLICY active_route ON channel_route USING (
  NOT EXISTS (SELECT 1 FROM store_archive a WHERE a.store_id=channel_route.store_id)
);
