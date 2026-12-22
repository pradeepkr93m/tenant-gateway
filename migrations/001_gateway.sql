-- Gateway control plane: plans, tenants, credentials, routes, usage.
CREATE SCHEMA IF NOT EXISTS gateway;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE gateway.plans (
  id                text PRIMARY KEY,                 -- 'free', 'growth', 'enterprise'
  name              text NOT NULL,
  burst             integer NOT NULL CHECK (burst > 0),            -- token-bucket capacity
  refill_per_sec    numeric(12,3) NOT NULL CHECK (refill_per_sec > 0),
  sustained_per_min integer NOT NULL CHECK (sustained_per_min > 0), -- sliding window, 60s
  monthly_quota     bigint NOT NULL CHECK (monthly_quota > 0),      -- billable units / calendar month (UTC)
  stripe_price_id   text,                                          -- metered price the CSV maps to
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE gateway.tenants (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug               text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name               text NOT NULL,
  plan_id            text NOT NULL REFERENCES gateway.plans(id),
  -- Migration lever: 'shadow' evaluates limits and logs would-be 429s without enforcing.
  enforcement        text NOT NULL DEFAULT 'shadow' CHECK (enforcement IN ('shadow', 'enforce')),
  stripe_customer_id text,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE gateway.api_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES gateway.tenants(id) ON DELETE CASCADE,
  prefix       text NOT NULL,                 -- shown in UI/logs, e.g. 'tgw_live_3f9a1c2b'
  key_hash     bytea NOT NULL UNIQUE,         -- HMAC-SHA256(pepper, full key); plaintext is never stored
  label        text NOT NULL DEFAULT '',
  source       text NOT NULL DEFAULT 'issued' CHECK (source IN ('issued', 'imported')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz,                   -- set on rotation: old key keeps working until then
  revoked_at   timestamptz,
  last_used_at timestamptz,
  rotated_to   uuid REFERENCES gateway.api_keys(id)
);
CREATE INDEX api_keys_tenant_idx ON gateway.api_keys (tenant_id);

-- OAuth2 / OIDC issuers whose JWTs the gateway accepts.
-- tenant_id set: the issuer belongs to one tenant (their own IdP). tenant_id NULL: a platform IdP
-- whose tokens name the tenant in `tenant_claim`.
CREATE TABLE gateway.oauth_issuers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer       text NOT NULL UNIQUE,
  jwks_uri     text NOT NULL,
  audience     text NOT NULL,
  tenant_id    uuid REFERENCES gateway.tenants(id) ON DELETE CASCADE,
  tenant_claim text NOT NULL DEFAULT 'tenant',
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Routes: tenant-specific rows win over global (tenant_id NULL) rows with the same prefix.
CREATE TABLE gateway.routes (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name               text NOT NULL,                 -- limiter + metering key, e.g. 'payments'
  tenant_id          uuid REFERENCES gateway.tenants(id) ON DELETE CASCADE,
  path_prefix        text NOT NULL CHECK (path_prefix ~ '^/'),
  upstream_url       text NOT NULL,
  strip_prefix       boolean NOT NULL DEFAULT false,
  cost               integer NOT NULL DEFAULT 1 CHECK (cost > 0),  -- billable units per call
  burst_override     integer,
  sustained_override integer,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX routes_scope_prefix_uq ON gateway.routes (COALESCE(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), path_prefix);

-- Usage, aggregated per hour. Written in batches by the async meter.
CREATE TABLE gateway.usage_hourly (
  tenant_id     uuid NOT NULL REFERENCES gateway.tenants(id) ON DELETE CASCADE,
  route         text NOT NULL,
  hour          timestamptz NOT NULL,
  requests      bigint NOT NULL DEFAULT 0,  -- everything that reached the limiter
  billable      bigint NOT NULL DEFAULT 0,  -- forwarded and upstream status < 500
  units         bigint NOT NULL DEFAULT 0,  -- billable * route cost
  limited       bigint NOT NULL DEFAULT 0,  -- answered 429
  shadow_limited bigint NOT NULL DEFAULT 0, -- would have been 429 (shadow mode), forwarded anyway
  errors        bigint NOT NULL DEFAULT 0,  -- upstream 5xx or unreachable
  PRIMARY KEY (tenant_id, route, hour)
);
CREATE INDEX usage_hourly_hour_idx ON gateway.usage_hourly (hour);

-- Idempotency for meter flushes: a batch retried after a timeout is not counted twice.
CREATE TABLE gateway.meter_batches (
  batch_id   text PRIMARY KEY,
  flushed_at timestamptz NOT NULL DEFAULT now()
);
