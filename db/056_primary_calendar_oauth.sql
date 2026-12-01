SET LOCAL search_path TO night,pg_catalog;
-- Main-calendar availability can use the account owner's explicit read-only
-- OAuth grant without requiring external sharing with a service account.
ALTER TABLE interview_google_session ADD COLUMN primary_requested boolean NOT NULL DEFAULT false;
ALTER TABLE interview_shared_calendar ADD COLUMN freebusy_via_oauth boolean NOT NULL DEFAULT false;
