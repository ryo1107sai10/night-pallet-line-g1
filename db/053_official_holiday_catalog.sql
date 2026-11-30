SET search_path = night, pg_catalog;

-- Public government calendar data shared by every tenant and runtime instance.
-- No applicant/store data belongs in these tables.
CREATE TABLE japan_holiday_catalog (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  years jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(years)='object'),
  revision integer NOT NULL DEFAULT 0 CHECK (revision>=0),
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  last_change_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  attempt_id uuid,
  last_error text CHECK (last_error IN ('source_unavailable','invalid_data'))
);
INSERT INTO japan_holiday_catalog(singleton) VALUES(true);

CREATE TABLE japan_holiday_change (
  revision integer PRIMARY KEY CHECK (revision>0),
  added_dates text[] NOT NULL DEFAULT '{}',
  removed_dates text[] NOT NULL DEFAULT '{}',
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE interview_recurring_rule
  ADD COLUMN holiday_catalog_revision integer NOT NULL DEFAULT 0 CHECK (holiday_catalog_revision>=0),
  ADD COLUMN holiday_repair_at timestamptz NOT NULL DEFAULT now();
