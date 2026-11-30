SET search_path = night, pg_catalog;
ALTER TABLE store ADD COLUMN google_write_include_name boolean NOT NULL DEFAULT false;
