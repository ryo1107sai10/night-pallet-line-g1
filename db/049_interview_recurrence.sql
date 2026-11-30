SET search_path = night, pg_catalog;

ALTER TABLE store ADD COLUMN interview_holidays_closed boolean NOT NULL DEFAULT false;

-- One continuing schedule per recruitment channel; each remains scoped to its store.
CREATE TABLE interview_recurring_rule (
  channel_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  store_id uuid NOT NULL,
  host_id uuid,
  first_day date NOT NULL,
  next_day date NOT NULL,
  weekdays integer[] NOT NULL CHECK (cardinality(weekdays) BETWEEN 1 AND 7 AND weekdays <@ ARRAY[0,1,2,3,4,5,6]),
  start_minute integer NOT NULL CHECK (start_minute BETWEEN 0 AND 1410 AND start_minute % 30=0),
  end_minute integer NOT NULL CHECK (end_minute BETWEEN 30 AND 1440 AND end_minute % 30=0),
  minutes integer NOT NULL CHECK (minutes BETWEEN 30 AND 180 AND minutes % 30=0),
  instructions text NOT NULL CHECK (length(instructions) BETWEEN 1 AND 800),
  enabled boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  last_status text NOT NULL DEFAULT 'ready' CHECK (last_status IN ('ready','google_unavailable','holiday_unavailable','settings_changed','error')),
  FOREIGN KEY (tenant_id,store_id,channel_id) REFERENCES channel(tenant_id,store_id,id),
  FOREIGN KEY (tenant_id,store_id,host_id) REFERENCES interview_host(tenant_id,store_id,id),
  CHECK (end_minute-start_minute >= minutes),
  CHECK (next_day >= first_day)
);
ALTER TABLE interview_recurring_rule ENABLE ROW LEVEL SECURITY;
ALTER TABLE interview_recurring_rule FORCE ROW LEVEL SECURITY;
CREATE POLICY store_scope ON interview_recurring_rule USING (tenant_id=scope_tenant() AND store_id=scope_store())
  WITH CHECK (tenant_id=scope_tenant() AND store_id=scope_store());
