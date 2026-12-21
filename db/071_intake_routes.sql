SET LOCAL search_path TO night,pg_catalog;
SET LOCAL lock_timeout='3s';
CREATE TABLE recruitment_intake_version (
  tenant_id uuid NOT NULL,store_id uuid NOT NULL,channel_id uuid NOT NULL,
  revision integer NOT NULL,settings jsonb NOT NULL, published_at timestamptz NOT NULL,
  actor_id uuid,retired boolean NOT NULL DEFAULT false,
  PRIMARY KEY(channel_id,revision),
  FOREIGN KEY (tenant_id,store_id,channel_id) REFERENCES channel(tenant_id,store_id,id)
);
-- Only the scoped opaque subject is retained, never an answer or LINE identifier.
CREATE TABLE recruitment_intake_path (
  tenant_id uuid NOT NULL,store_id uuid NOT NULL,channel_id uuid NOT NULL,
  revision integer NOT NULL,question text NOT NULL,route integer NOT NULL,
  subject text NOT NULL,entered_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(channel_id,revision,question,route,subject),
  FOREIGN KEY (tenant_id,store_id,channel_id) REFERENCES channel(tenant_id,store_id,id),
  FOREIGN KEY (channel_id,revision) REFERENCES recruitment_intake_version(channel_id,revision)
);
ALTER TABLE recruitment_intake_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE recruitment_intake_version FORCE ROW LEVEL SECURITY;
CREATE POLICY store_scope ON recruitment_intake_version USING(tenant_id=scope_tenant() AND store_id=scope_store());
ALTER TABLE recruitment_intake_path ENABLE ROW LEVEL SECURITY;
ALTER TABLE recruitment_intake_path FORCE ROW LEVEL SECURITY;
CREATE POLICY store_scope ON recruitment_intake_path USING(tenant_id=scope_tenant() AND store_id=scope_store());
ALTER TABLE recruitment_intake_run DROP CONSTRAINT recruitment_intake_run_stage_check,
  ADD CONSTRAINT recruitment_intake_run_stage_check CHECK(stage IN
    ('invited','consent','name','station','age','age_review','question','post_question','branch_review','ended','complete','cancelled'));
