SET LOCAL search_path TO night,pg_catalog;
-- NULL preserves legacy per-store reception hours until an operator saves weekly settings.
ALTER TABLE store ADD COLUMN interview_weekly_schedule jsonb
  CHECK(interview_weekly_schedule IS NULL OR jsonb_typeof(interview_weekly_schedule)='object');
ALTER TABLE interview_recurring_rule ADD COLUMN use_weekly_schedule boolean NOT NULL DEFAULT false;
