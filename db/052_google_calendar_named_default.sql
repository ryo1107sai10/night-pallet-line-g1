SET search_path = night, pg_catalog;

-- Keep permissions and synchronization switches unchanged. New stores
-- inherit a named title, while existing stores use the tenant/store-scoped
-- migration below. Individual administrators may still opt out afterward.
ALTER TABLE store ALTER COLUMN google_write_include_name SET DEFAULT true;

DO $$
DECLARE
  t record;
  store_ids uuid[];
  sid uuid;
BEGIN
  FOR t IN SELECT tenant_id FROM tenant_route ORDER BY tenant_id LOOP
    PERFORM set_config('night.tenant', t.tenant_id::text, true);
    PERFORM set_config('night.store', '', true);
    PERFORM set_config('night.all_stores', 'yes', true);
    SELECT array_agg(id ORDER BY id) INTO store_ids
      FROM store WHERE tenant_id=t.tenant_id AND NOT google_write_include_name;
    FOREACH sid IN ARRAY coalesce(store_ids, ARRAY[]::uuid[]) LOOP
      PERFORM set_config('night.store', sid::text, true);
      PERFORM set_config('night.all_stores', 'no', true);
      UPDATE store SET google_write_include_name=true, revision=revision+1
      WHERE id=sid AND NOT google_write_include_name;
      IF FOUND THEN
        INSERT INTO audit (tenant_id,store_id,actor_id,operation,object_id,reason,details)
        VALUES (t.tenant_id,sid,NULL,'interview.google.title.default',sid,'全店舗の表示名の初期設定を変更',
          jsonb_build_object('include_name',true));
        -- Refresh upcoming reservations only when writing is already
        -- enabled and a write-authorized connection is recorded.
        INSERT INTO interview_google_sync (booking_id,tenant_id,store_id,channel_id,revision)
        SELECT b.id,b.tenant_id,b.store_id,b.channel_id,b.revision
        FROM interview_booking b
        JOIN interview_slot sl ON sl.id=b.slot_id
        JOIN store st ON st.id=b.store_id
        WHERE b.store_id=sid AND b.status='confirmed' AND sl.starts_at>now()
          AND st.google_calendar_enabled AND st.google_write_enabled
          AND (EXISTS (SELECT 1 FROM interview_google_calendar g WHERE g.store_id=sid AND g.write_granted)
            OR EXISTS (SELECT 1 FROM interview_shared_calendar g WHERE g.store_id=sid AND g.write_granted))
        ON CONFLICT (booking_id) DO UPDATE SET revision=excluded.revision,status='queued',
          attempts=0,next_at=now(),last_error=NULL;
      END IF;
    END LOOP;
  END LOOP;
  PERFORM set_config('night.tenant', '', true);
  PERFORM set_config('night.store', '', true);
  PERFORM set_config('night.all_stores', 'no', true);
END $$;
