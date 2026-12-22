-- Sample upstream ("payments" service) showing Postgres row-level security keyed on the
-- tenant id the gateway injects. In production this lives in the service's own database;
-- it shares the demo database here to keep the compose file small.
CREATE SCHEMA IF NOT EXISTS sample;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sample_app') THEN
    -- No BYPASSRLS, not the table owner: policies always apply to this role.
    CREATE ROLE sample_app LOGIN PASSWORD 'sample_app' NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;

CREATE TABLE sample.payments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency     char(3) NOT NULL,
  reference    text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_tenant_idx ON sample.payments (tenant_id, created_at DESC);

ALTER TABLE sample.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE sample.payments FORCE ROW LEVEL SECURITY;

-- current_setting(..., true) returns NULL when unset, so a request that forgot to set the
-- tenant sees zero rows and cannot insert, instead of seeing everything.
CREATE POLICY tenant_isolation ON sample.payments
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

GRANT USAGE ON SCHEMA sample TO sample_app;
GRANT SELECT, INSERT ON sample.payments TO sample_app;
