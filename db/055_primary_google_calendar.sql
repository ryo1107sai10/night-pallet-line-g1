SET LOCAL search_path TO night,pg_catalog;
-- Google identifies the selected account's main calendar by its canonical
-- email-style ID, not the account-relative alias "primary".
-- The API requires a short-lived, actor/store-bound discovery proof before
-- establishing a new main-calendar connection. The existing global UNIQUE
-- constraint still prevents linking the same managed calendar to two stores.
ALTER TABLE interview_shared_calendar DROP CONSTRAINT interview_shared_calendar_calendar_id_check;
ALTER TABLE interview_shared_calendar ADD CONSTRAINT interview_shared_calendar_calendar_id_check
  CHECK (length(calendar_id)<=250 AND calendar_id ~ '^[a-z0-9._+%#-]+@[a-z0-9][a-z0-9.-]*[a-z0-9]$');
