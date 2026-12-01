SET LOCAL search_path TO night,pg_catalog;

-- A management agency can be established before it signs its first store.
-- The existing supervisor/tenant relationship stays authoritative.
ALTER TABLE platform_registration ALTER COLUMN store_id DROP NOT NULL;

-- Only new agencies explicitly registered by a platform supervisor get this
-- additional server-side allowance. Existing stores/tenants are unaffected.
ALTER TABLE platform_registration ADD COLUMN automation_allowed boolean NOT NULL DEFAULT false;
