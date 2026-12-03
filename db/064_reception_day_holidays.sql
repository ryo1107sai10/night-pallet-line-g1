SET LOCAL search_path TO night,pg_catalog;
-- Existing recurring rules recheck only overnight slots previously excluded
-- by the civil-date holiday policy. No booking or slot record is rewritten.
ALTER TABLE interview_recurring_rule
  ADD COLUMN reception_holiday_version integer NOT NULL DEFAULT 0
  CHECK(reception_holiday_version IN (0,1));
