SET LOCAL search_path TO night,pg_catalog;

-- All existing caps are intentional until an administrator explicitly changes them.
-- No UPDATE of the stores, their revisions, jobs, or delivery versions.
ALTER TABLE store
  ALTER COLUMN monthly_limit DROP DEFAULT,
  ALTER COLUMN monthly_limit DROP NOT NULL,
  ADD COLUMN notification_reserve_percent integer NOT NULL DEFAULT 0
    CHECK (notification_reserve_percent BETWEEN 0 AND 100);
-- New stores have no additional local cap and reserve the final 10% for interviews.
ALTER TABLE store ALTER COLUMN notification_reserve_percent SET DEFAULT 10;
