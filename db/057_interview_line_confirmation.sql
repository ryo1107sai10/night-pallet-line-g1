SET LOCAL search_path TO night,pg_catalog;
ALTER TABLE webhook_event DROP CONSTRAINT webhook_event_action_check;
ALTER TABLE webhook_event ADD CONSTRAINT webhook_event_action_check CHECK(action IN ('interview_link','customer_link','interview_request_confirm','interview_request_reject'));
ALTER TABLE webhook_event ADD COLUMN interview_request_id uuid;
DO $$
DECLARE cname text;
BEGIN
  SELECT conname INTO cname FROM pg_constraint WHERE conrelid='service_delivery'::regclass AND contype='c'
    AND pg_get_constraintdef(oid) LIKE '%''interview_confirm''%';
  EXECUTE format('ALTER TABLE service_delivery DROP CONSTRAINT %I',cname);
END $$;
ALTER TABLE service_delivery ADD CHECK(kind IN ('interview_confirm','interview_reminder','interview_waitlist','chat_reply','interview_link','customer_link','intake_prompt','interview_reminder_3h','interview_request','interview_request_result'));
CREATE TABLE interview_line_request (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, store_id uuid NOT NULL, channel_id uuid NOT NULL,
  applicant_key text NOT NULL, user_key text NOT NULL, generation integer NOT NULL,
  link_token_hash text NOT NULL REFERENCES interview_link_token(token_hash) ON DELETE CASCADE,
  action text NOT NULL CHECK(action IN ('book','reschedule','cancel')),
  payload_box text, state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','confirmed','failed','rejected','expired')),
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, resolved_at timestamptz,
  FOREIGN KEY(tenant_id,store_id,channel_id) REFERENCES channel(tenant_id,store_id,id)
);
CREATE INDEX interview_request_recent ON interview_line_request(channel_id,applicant_key,created_at DESC);
CREATE UNIQUE INDEX interview_request_pending ON interview_line_request(channel_id,applicant_key) WHERE state='pending';
CREATE TABLE interview_abuse_control (
  tenant_id uuid NOT NULL, store_id uuid NOT NULL, channel_id uuid NOT NULL,
  applicant_key text NOT NULL, blocked_at timestamptz, flagged_at timestamptz,
  PRIMARY KEY(channel_id,applicant_key), FOREIGN KEY(tenant_id,store_id,channel_id) REFERENCES channel(tenant_id,store_id,id)
);
CREATE TABLE interview_abuse_event (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, store_id uuid NOT NULL, channel_id uuid NOT NULL,
  applicant_key text NOT NULL, action text NOT NULL CHECK(action IN ('reschedule','cancel')),
  created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(tenant_id,store_id,channel_id) REFERENCES channel(tenant_id,store_id,id)
);
CREATE INDEX interview_abuse_recent ON interview_abuse_event(channel_id,applicant_key,created_at DESC);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['interview_line_request','interview_abuse_control','interview_abuse_event'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY store_scope ON %I USING (tenant_id=scope_tenant() AND store_id=scope_store())',t);
  END LOOP;
END $$;
