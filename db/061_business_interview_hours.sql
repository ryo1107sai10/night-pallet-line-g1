SET LOCAL search_path TO night,pg_catalog;

-- Existing stores keep their current manual reception hours until an
-- operator explicitly enters their actual business hours.
ALTER TABLE store
  ADD COLUMN business_open_minute integer,
  ADD COLUMN business_close_minute integer,
  ADD COLUMN interview_hours_mode text NOT NULL DEFAULT 'manual' CHECK(interview_hours_mode IN ('manual','business')),
  ADD COLUMN interview_before_open integer NOT NULL DEFAULT 60 CHECK(interview_before_open IN (0,30,60,90,120)),
  ADD COLUMN interview_after_close integer NOT NULL DEFAULT 60 CHECK(interview_after_close IN (0,30,60,90,120)),
  ADD CONSTRAINT business_hours_valid CHECK (
    (business_open_minute IS NULL AND business_close_minute IS NULL AND interview_hours_mode='manual') OR
    (business_open_minute IS NOT NULL AND business_close_minute IS NOT NULL
      AND business_open_minute BETWEEN 0 AND 1410
      AND business_close_minute>business_open_minute AND business_close_minute<=business_open_minute+1440
      AND business_open_minute%30=0 AND business_close_minute%30=0)
  );
ALTER TABLE store DROP CONSTRAINT interview_hours_valid;
ALTER TABLE store ADD CONSTRAINT interview_hours_valid CHECK (
  interview_open_minute BETWEEN 0 AND 1410 AND interview_close_minute>interview_open_minute
  AND interview_close_minute<=interview_open_minute+1440
  AND interview_open_minute%30=0 AND interview_close_minute%30=0
);
-- The repeating schedule is expressed relative to the reception date.
-- 25:00 is 01:00 the following civil day.
ALTER TABLE interview_recurring_rule DROP CONSTRAINT interview_recurring_rule_start_minute_check;
ALTER TABLE interview_recurring_rule DROP CONSTRAINT interview_recurring_rule_end_minute_check;
ALTER TABLE interview_recurring_rule ADD CONSTRAINT interview_recurring_rule_start_minute_check CHECK(start_minute BETWEEN 0 AND 2850 AND start_minute%30=0);
ALTER TABLE interview_recurring_rule ADD CONSTRAINT interview_recurring_rule_end_minute_check CHECK(end_minute BETWEEN 30 AND 2880 AND end_minute%30=0 AND end_minute-start_minute<=1440);
