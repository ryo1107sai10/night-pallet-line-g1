SET LOCAL search_path TO night,pg_catalog;

-- Only raise the ceiling for newly issued links. Existing expiry times stay intact.
ALTER POLICY reset_supervisor ON master_password_reset WITH CHECK (
  tenant_id=scope_tenant() AND attempts=0
  AND expires_at>now() AND expires_at<=statement_timestamp()+interval '24 hours'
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
