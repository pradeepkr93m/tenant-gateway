# tenant-gateway

A multi-tenant API gateway for a payments-style platform: every call is tied to a verified tenant and plan, rate-limited and quota-checked atomically in Redis, metered for usage-based billing without adding latency, and routed to that tenant's upstream. A **shadow mode** lets existing integrations move behind the gateway without changing any client code.

Node.js 22 · TypeScript · Fastify 5 · Redis (Lua) · PostgreSQL (row-level security) · React admin page · undici-based load test

## Summary

| Concern | What it does |
|---|---|
| **Auth** | API keys (`tgw_live_<id>_<secret>`) stored only as HMAC-SHA256 with a server-side pepper, identifiable by prefix, rotation with a grace period. OAuth2 access tokens (JWT) verified against the issuer's JWKS; issuers are either platform-wide (tenant comes from a claim) or owned by one tenant. |
| **Tenant isolation** | The gateway strips every client-sent `X-Tenant-*` / `X-Gateway-*` header, injects the verified `X-Tenant-Id`, and signs it (HMAC with timestamp, method and path). The sample upstream rejects unsigned calls and runs queries under Postgres RLS keyed on that id. |
| **Rate limits & quotas** | One Lua script per request checks a token bucket (burst), a 60-second sliding window (sustained) and the monthly quota, all-or-nothing, using Redis server time. Per tenant + route; quota per tenant, in billable units. Standard `RateLimit-*` headers; 429 with `Retry-After`. |
| **Metering** | `meter.record()` is an in-memory map update. A background flush writes hourly aggregates to Postgres in one idempotent transaction per batch. Usage CSV export shaped like Stripe meter events (described, not called). |
| **Migration** | Per-tenant `shadow` / `enforce`. Shadow evaluates every limit, forwards the call anyway, tags it `X-RateLimit-Shadow`, and counts would-be 429s. A readiness report tells you when a tenant can be flipped. Existing keys can be imported and still sent in their old header. |
| **Admin** | React page at `/ui/`: tenants, plans, enforcement toggle, readiness, key issue / rotate / revoke, live usage with per-second sparkline and quota bar, CSV export. |

## Architecture

```mermaid
flowchart LR
    C[Client<br/>API key or OAuth2 JWT] -->|HTTPS| G

    subgraph G[tenant-gateway · Fastify]
      direction TB
      A[1 · Authenticate<br/>key hash / JWKS verify<br/>in-process cache] --> R[2 · Route<br/>tenant route beats global<br/>longest prefix]
      R --> L[3 · Limit<br/>1 EVALSHA: burst + window + quota]
      L -->|enforce + over limit| X[429 + Retry-After]
      L -->|allowed, or shadow| P[4 · Proxy<br/>strip client tenant headers<br/>inject + sign X-Tenant-Id]
      P --> M[5 · meter.record<br/>in-memory, no I/O]
    end

    A -.cache miss.-> PG[(Postgres<br/>gateway schema)]
    L <--> RD[("Redis<br/>limiter keys, hash tag per tenant")]
    RD -. pub/sub invalidation<br/>revoke, plan change .-> A
    M -. flush every 1 s<br/>idempotent batch .-> PG
    P --> U[Upstream service<br/>verifies signature]
    U --> RLS[(Postgres RLS<br/>app.tenant_id)]
    PG --> E[Usage CSV<br/>→ billing import]
    AD[Admin UI /ui/] --> API[Admin API /admin] --> PG
```

On the hot path the gateway does one Redis round trip (the limiter) and, on a cold cache, one Postgres lookup. Everything else (`last_used_at`, usage rows) is batched off the request.

## Run it

### Docker Compose

```bash
docker compose up --build
```

```bash
docker compose logs seed
```

The seed job prints one API key for each demo tenant: `acme` (growth, enforce), `globex` (free, shadow) and `initech` (enterprise, enforce). The gateway listens on `http://localhost:8080` and the admin UI is at `http://localhost:8080/ui/` (token `dev-admin-token`).

```bash
curl -i -H "Authorization: Bearer $ACME_KEY" -H 'content-type: application/json' \
  -d '{"amountMinor":1250,"currency":"GBP","reference":"ord-1"}' http://localhost:8080/v1/payments
```

### Without Docker

You need Postgres 14+ (with a role that can `CREATE ROLE`) and Redis 6.2+.

```bash
npm ci && npm run build && npm run build:admin
```

```bash
DATABASE_URL=postgres://... npm run migrate
```

```bash
DATABASE_URL=postgres://... SAMPLE_UPSTREAM_URL=http://localhost:9000 npm run seed
```

```bash
UPSTREAM_DATABASE_URL=postgres://sample_app:sample_app@.../db PORT=9000 npm run start:upstream
```

```bash
DATABASE_URL=postgres://... REDIS_URL=redis://... ADMIN_UI_DIR=admin/dist npm start
```

### Tests

The tests run against a real Postgres and Redis, not mocks:

```bash
TEST_DATABASE_URL=postgres://postgres@localhost:5432/tgw_test TEST_REDIS_URL=redis://localhost:6379/15 npm test
```

| File | What it proves |
|---|---|
| `test/limiter.test.ts` | 1,000 concurrent checks from 4 Redis connections (stand-ins for 4 replicas) admit **exactly** `burst`. The same holds for the sliding window and for the quota in units. A request denied by the window consumes no burst tokens. Refill and `Retry-After` are accurate, tenants and routes are independent, and the keys are cluster-safe. |
| `test/keys.test.ts` | Only the hash is stored. During the grace period both the old and the new key work on two gateway replicas, then only the new one. Rotating twice never extends the old key. Revocation reaches a replica that cached the key, without waiting for the TTL. Suspension and imported legacy keys in a legacy header are covered too. |
| `test/isolation.test.ts` | A client-sent `X-Tenant-Id` is overwritten and credentials are not forwarded. RLS returns only the caller's rows and blocks cross-tenant writes; the RLS role sees 0 rows when no tenant is set. The upstream rejects unsigned, forged and replayed signatures. Tenant-specific routes work, and dot-segment escapes are blocked. For JWT: audience, expiry, unknown issuer, a rogue signing key, and a tenant-owned issuer claiming another tenant are all rejected. |
| `test/metering.test.ts` | 200 concurrent calls with burst 150 give exactly 150 × 200 and 50 × 429, and all 200 are metered after the flush (none before it). Route cost counts against the quota. Upstream 5xx calls are not billed. Shadow mode forwards everything, counts 30 would-be 429s, and limits once flipped. A retried flush batch is applied once. Counts survive a failed flush. The live view merges unflushed counts. The CSV export includes only closed hours and is deterministic. |

The test pool runs with the Postgres session time zone set to `Asia/Kolkata`. That setting caught a real bug: "this hour" was bucketed by local time instead of UTC.

`npm run smoke` runs the end-to-end smoke test (`scripts/smoke.ts`) against a running stack; CI runs it against `docker compose`.

## Migration without migration fatigue

Touching every client integration creates migration fatigue, so the rollout is designed to need **zero client changes**:

1. **Same credentials.** Import each client's existing key (`POST /admin/tenants/:id/keys/import`). It is stored hashed like any other key. If clients send it in a bespoke header, set `LEGACY_KEY_HEADER=x-merchant-key` and the gateway reads it from there. Cut-over is a DNS or base-URL change done by the platform team.
2. **Shadow first.** New tenants start in `shadow`. Every limit is evaluated and the counters advance exactly as if enforced, but an over-limit call is forwarded, tagged `X-RateLimit-Shadow: would-limit;reason=burst`, logged, and counted in `usage_hourly.shadow_limited`. Clients also start receiving `RateLimit-*` headers, which they can adopt at their own pace.
3. **Decide with data.** `GET /admin/tenants/:id/readiness` (also shown in the UI) reports would-be 429s per route over the last N days, with a recommendation: *safe to enforce*, *enforce but warn the tenant*, or *raise the plan or fix client retries first*.
4. **Flip one tenant at a time.** `PATCH /admin/tenants/:id {"enforcement":"enforce"}` takes effect on every replica through pub/sub, with no deploy. Flipping back is the same call.
5. **Headers, not code.** Client-sent `X-Tenant-Id` headers from old routing logic are ignored (and logged when they disagree), so old clients keep working while their tenant header becomes meaningless.

## Measured results

This is a closed-box test of gateway overhead: the same `GET /echo` (no database work) sent straight to the sample upstream and then through the gateway. "Through the gateway" includes key auth (cache hit), the limiter (one Redis `EVALSHA` per call, limits set high so every call runs the full script and is forwarded), header stripping, injection and HMAC signing, proxying, and metering. Latency is measured per request on the client, and overhead is the difference at each percentile. Script: [`bench/overhead.ts`](bench/overhead.ts); raw output: [`results/`](results).

Environment: Apple M5 (10 cores), 16 GiB, macOS, Node 24.24. Load generator, gateway, upstream, Redis 8.12 and Postgres 16 all ran **on the same laptop**, so they compete for CPU. These numbers are a relative overhead measurement, not production capacity.

**Fixed load, 2,000 req/s, 16 connections, 20 s** ([`results/overhead-rate-2000.md`](results/overhead-rate-2000.md)):

| Target | Requests | p50 ms | p95 ms | p99 ms |
|---|---:|---:|---:|---:|
| Upstream direct | 40,019 | 0.14 | 0.31 | 0.40 |
| Through gateway | 40,016 | 0.41 | 0.73 | 1.06 |
| **Gateway overhead** | | **0.28** | **0.42** | **0.66** |

Across three runs at 2,000 req/s, the overhead ranged from **0.28–0.38 ms at p50**, **0.42–0.53 ms at p95** and **0.66–1.60 ms at p99**. The table above is the last run, which is the one committed to `results/`. All runs returned 0 non-200 responses.

**Saturation, closed loop with 16 connections, 20 s** ([`results/overhead-saturation.md`](results/overhead-saturation.md)):

| Target | Req/s | p50 ms | p95 ms | p99 ms |
|---|---:|---:|---:|---:|
| Upstream direct | 122,030 | 0.13 | 0.16 | 0.22 |
| Through gateway | 24,399 | 0.59 | 0.81 | 3.29 |

One gateway process (a single Node event loop) saturated at about 24k req/s on this laptop, while sharing the CPU with the load generator, Redis and Postgres. Latency at saturation includes queueing, so treat the fixed-load table as the overhead figure.

Run it yourself against a running stack:

```bash
GATEWAY_URL=http://localhost:8080 UPSTREAM_URL=http://localhost:9000 RATE=2000 npm run bench
```

(In compose the upstream is not published to the host; publish port 9000 or run the bench inside the network.)

## Trade-offs and decisions

- **HMAC-SHA256 for key hashing, not bcrypt or argon2.** Issued keys have 256 bits of entropy, so a slow hash adds nothing against brute force and would add milliseconds to every cache miss. The pepper lives outside the database, so a stolen dump cannot be checked offline. Imported legacy keys may have less entropy, which is why imports under 24 characters are refused. Weak legacy keys should be rotated after cut-over.
- **One Lua script for all three limits.** This gives atomicity (no over-admission under concurrency, which the tests prove) and one round trip. It is all-or-nothing, so a call denied for sustained rate does not burn burst tokens. The script uses Redis `TIME`, so gateway replicas with skewed clocks agree. Every key shares the `{t:<tenant>}` hash tag, so it runs on Redis Cluster, and a single hot tenant lands on a single shard.
- **Sliding-window counter, not a log.** The window keeps two counters (O(1) memory) and is an approximation: it assumes requests in the previous window were evenly spread. A sorted-set log is exact but costs O(limit) memory per tenant and route.
- **The monthly quota is enforced in Redis; billing is computed in Postgres.** The Redis counter is a fast guard. `usage_hourly` is the billing record. They are independent, so they can be reconciled. If Redis loses the counter (a restart without persistence), a tenant could get a second helping of quota for that month, but billing stays correct.
- **Fail open when Redis is down** (`LIMITER_FAIL_MODE=open`, 50 ms command timeout). A payments API would rather serve unthrottled than refuse. Set `closed` to answer 503 instead.
- **Metering durability.** Counts sit in memory for up to `METER_FLUSH_MS` (1 s). A crash, as opposed to a graceful shutdown, which flushes, loses at most that window. Failed flushes are retried, and batch ids make retries idempotent. If billing needs zero loss, the next step is to `XADD` each event to a Redis Stream on the hot path (about 0.1 ms) and have a consumer group aggregate into Postgres, trading a little latency for durability.
- **Export only closed hours.** Meter-event identifiers are deterministic (`tgw:<tenant>:hour:<start>`), and billing systems de-duplicate on them. Exporting a still-open hour would lock in a partial value, so the export skips the current hour plus a settle margin, and monthly rows carry `final=false` until the month ends.
- **Caching vs. revocation.** Key and tenant lookups are cached in-process for 30 s; unknown keys are cached for 5 s, so a client hammering with a bad key cannot overload Postgres. Revocation, rotation, plan changes and route edits are pushed to every replica over Redis pub/sub. If a pub/sub message is lost, the TTL bounds the staleness. Rotation expiry is checked on every request against the cached `expires_at`, so a grace period ends on time.
- **Signed tenant header.** Upstreams should be on a private network anyway. The HMAC signature, with a timestamp and bound to method and path, is defence in depth if one becomes reachable directly. mTLS between gateway and upstream would be the production-grade version.
- **The demo shares one database.** The sample upstream's RLS table lives in a `sample` schema in the gateway's database to keep compose small. Its own role (`sample_app`, `NOBYPASSRLS`, not the owner, `FORCE ROW LEVEL SECURITY`) is what makes the demo honest.
- **Live per-second usage is per replica.** Totals (this hour, month to date) come from Postgres plus this replica's unflushed counts.

## Not covered or not verified

- **`docker compose up` has only run in CI.** The development machine has no Docker daemon. The CI `compose-smoke` job builds the image, starts the stack with `docker compose up --build`, and runs the end-to-end smoke test (`scripts/smoke.ts`) against the containers; it passed on the first push. Locally, every component ran as a separate process against Postgres 16 and Redis 8.12, and the same smoke test passed there too.
- **No real OAuth2 provider.** The JWT tests use a local JWKS server with generated RS256 keys. The verification code is standard `jose` `jwtVerify` with a remote JWKS, but no Auth0, Okta or Cognito tenant was used.
- **Stripe is not called.** The CSV is shaped for a meter-event import (event name, customer id, value, identifier, timestamp); uploading it is left to the billing system.
- **No per-IP pre-auth throttling, WebSocket proxying, or request-body size limits per plan.**

## Layout

```text
src/
  gateway.ts          request pipeline: auth → route → limit → proxy → meter
  limiter/            limiter.lua (atomic burst + window + quota), headers
  auth/               key format and hashing, principal resolver (keys + JWKS), caches
  metering/           async meter, idempotent flush, usage CSV
  admin/routes.ts     admin API (plans, tenants, keys, routes, issuers, usage, readiness)
  proxy/              route table, tenant-header signing
upstream/             sample payments service with RLS
migrations/           gateway schema; sample schema and RLS policy
admin/                React admin page (Vite)
bench/overhead.ts     gateway overhead benchmark
scripts/              seed, smoke
test/                 vitest suites against real Postgres and Redis
```

## Licence

MIT
