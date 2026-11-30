SET search_path = night, pg_catalog;
ALTER TABLE interview_shared_calendar ADD COLUMN write_granted boolean NOT NULL DEFAULT false;
