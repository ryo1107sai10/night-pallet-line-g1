SET LOCAL search_path TO night,pg_catalog;

-- Old free/busy and service-account connections retain their current format.
-- New events OAuth credentials are encrypted with a dedicated key and bound
-- to the authorizing master, tenant, store, and canonical primary calendar.
ALTER TABLE interview_google_calendar ADD COLUMN oauth_events boolean NOT NULL DEFAULT false;
ALTER TABLE interview_google_calendar ADD COLUMN linked_by uuid;
ALTER TABLE interview_google_calendar ADD COLUMN reconnect_required_at timestamptz;
ALTER TABLE interview_google_calendar ADD FOREIGN KEY (tenant_id,linked_by) REFERENCES staff(tenant_id,id);
ALTER TABLE interview_google_calendar ADD CHECK (NOT oauth_events OR (write_granted AND linked_by IS NOT NULL AND calendar_id<>'primary'));
ALTER TABLE calendar_link_request ADD COLUMN oauth_events boolean NOT NULL DEFAULT false;

-- When the new connection is explicitly disconnected, do not silently fall
-- back to a hard-coded legacy service-account binding.
ALTER TABLE store ADD COLUMN google_events_disconnected boolean NOT NULL DEFAULT false;
