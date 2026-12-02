SET LOCAL search_path TO night,pg_catalog;

-- A delegated link authorizes only this store's calendar setup. No staff
-- session or general management access is created for the recipient.
CREATE TABLE calendar_link_request (
  store_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  issuer_id uuid NOT NULL,
  expected_email text NOT NULL,
  token_box text,
  want_write boolean NOT NULL DEFAULT false,
  baseline text NOT NULL,
  status text NOT NULL CHECK(status IN ('waiting','authorizing','choosing','completed','revoked','expired')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  attempt_expires_at timestamptz,
  verifier_box text,
  pending_box text,
  completed_at timestamptz,
  UNIQUE (tenant_id,store_id),
  FOREIGN KEY (tenant_id,store_id) REFERENCES store(tenant_id,id),
  FOREIGN KEY (tenant_id,issuer_id) REFERENCES staff(tenant_id,id)
);
ALTER TABLE calendar_link_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE calendar_link_request FORCE ROW LEVEL SECURITY;
CREATE POLICY store_scope ON calendar_link_request
  USING (tenant_id=scope_tenant() AND store_id=scope_store())
  WITH CHECK (tenant_id=scope_tenant() AND store_id=scope_store());

-- Only hashed capabilities and routing identifiers are readable before RLS scope is established.
CREATE TABLE calendar_link_request_route (
  store_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  state_hash text UNIQUE,
  browser_hash text UNIQUE,
  expires_at timestamptz NOT NULL,
  attempt_expires_at timestamptz,
  FOREIGN KEY (tenant_id,store_id) REFERENCES calendar_link_request(tenant_id,store_id) ON DELETE CASCADE
);
CREATE INDEX calendar_request_expiry ON calendar_link_request_route(expires_at);
CREATE INDEX calendar_request_attempt_expiry ON calendar_link_request_route(attempt_expires_at) WHERE attempt_expires_at IS NOT NULL;
