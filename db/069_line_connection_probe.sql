SET LOCAL search_path TO night,pg_catalog;
-- Only new tests use this state. No existing channel, reservation or delivery is rewritten.
CREATE TABLE line_probe (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL, store_id uuid NOT NULL, channel_id uuid NOT NULL,
  generation integer NOT NULL, revision integer NOT NULL, actor_id uuid NOT NULL,
  purpose text NOT NULL CHECK(purpose IN ('customer','recruitment')),
  device text NOT NULL CHECK(device IN ('phone','desktop')),
  code_hash text NOT NULL UNIQUE,
  issued_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  failed_events text[] NOT NULL DEFAULT '{}', received_event text, received_at timestamptz,
  receipt_at timestamptz, completed_at timestamptz, completed_revision integer,
  failure text,
  FOREIGN KEY (tenant_id,store_id,channel_id) REFERENCES channel(tenant_id,store_id,id),
  FOREIGN KEY (tenant_id,actor_id) REFERENCES staff(tenant_id,id),
  CHECK (expires_at <= issued_at + interval '5 minutes' AND cardinality(failed_events)<=5),
  CHECK (completed_at IS NULL OR (received_at IS NOT NULL AND receipt_at IS NOT NULL))
);
CREATE INDEX line_probe_latest ON line_probe (channel_id, generation, issued_at DESC);
ALTER TABLE line_probe ENABLE ROW LEVEL SECURITY;
ALTER TABLE line_probe FORCE ROW LEVEL SECURITY;
CREATE POLICY scope_guard ON line_probe USING
  (tenant_id=scope_tenant() AND (scope_all_stores() OR store_id=scope_store()));
