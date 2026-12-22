/**
 * End-to-end smoke test against a running stack (docker compose, or local processes).
 * Env: GATEWAY_URL (http://localhost:8080), ADMIN_TOKEN, UPSTREAM_INTERNAL_URL (the upstream as
 * the gateway sees it, http://upstream:9000 in compose).
 */
import { randomUUID } from 'node:crypto';

const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080';
const ADMIN = process.env.ADMIN_TOKEN ?? 'dev-admin-token';
const UPSTREAM = process.env.UPSTREAM_INTERNAL_URL ?? 'http://upstream:9000';

function check(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok   ${msg}`);
}

async function admin(method: string, path: string, body?: unknown) {
  const res = await fetch(`${GW}/admin${path}`, {
    method,
    headers: { authorization: `Bearer ${ADMIN}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text };
}

const deadline = Date.now() + 120_000;
for (;;) {
  const ok = await fetch(`${GW}/readyz`).then((r) => r.ok, () => false);
  if (ok) break;
  if (Date.now() > deadline) check(false, 'gateway became ready within 120 s');
  await new Promise((r) => setTimeout(r, 1000));
}
check(true, 'gateway ready (Postgres + Redis reachable)');

const id = randomUUID().slice(0, 8);
check((await admin('PUT', `/plans/smoke-${id}`, { name: 'Smoke', burst: 5, refillPerSec: 0.01, sustainedPerMin: 1000, monthlyQuota: 1000 })).status === 200, 'plan created');
const tenant = await admin('POST', '/tenants', { slug: `smoke-${id}`, name: 'Smoke', planId: `smoke-${id}`, enforcement: 'enforce' });
check(tenant.status === 201, 'tenant created');
const key = (await admin('POST', `/tenants/${tenant.body.id}/keys`, { label: 'smoke' })).body.key as string;
check(typeof key === 'string' && key.startsWith('tgw_live_'), 'key issued');
for (const [name, prefix, target] of [['echo', '/smoke/echo', '/echo'], ['payments', '/smoke/payments', '/payments']]) {
  check((await admin('POST', '/routes', { name, tenantId: tenant.body.id, pathPrefix: prefix, upstreamUrl: UPSTREAM + target, stripPrefix: true })).status === 201, `route ${prefix}`);
}

const auth = { authorization: `Bearer ${key}` };
const echo = await fetch(`${GW}/smoke/echo`, { headers: { ...auth, 'x-tenant-id': '00000000-0000-0000-0000-000000000000' } });
const echoBody = (await echo.json()) as { tenant: string };
check(echo.status === 200 && echoBody.tenant === tenant.body.id, 'verified tenant id injected; client-sent X-Tenant-Id ignored');
check(echo.headers.get('ratelimit-policy') === '1000;w=60;burst=5', 'RateLimit-Policy header');

const created = await fetch(`${GW}/smoke/payments`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ amountMinor: 999, currency: 'EUR', reference: 'smoke' }) });
check(created.status === 201, 'payment created through gateway (RLS insert)');
const list = (await (await fetch(`${GW}/smoke/payments`, { headers: auth })).json()) as { count: number };
check(list.count === 1, 'RLS: tenant sees only its own payment');

const statuses: number[] = [];
let retryAfter: string | null = null;
// Burst is per tenant + route: /smoke/echo has used 1 of its 5 tokens so far.
for (let i = 0; i < 6; i++) {
  const r = await fetch(`${GW}/smoke/echo`, { headers: auth });
  await r.arrayBuffer();
  statuses.push(r.status);
  if (r.status === 429) retryAfter = r.headers.get('retry-after');
}
check(statuses.join(',') === '200,200,200,200,429,429', `burst of 5 enforced (got ${statuses.join(',')})`);
check(Number(retryAfter) >= 1, '429 carries Retry-After');

await new Promise((r) => setTimeout(r, 2500));
const live = await admin('GET', '/usage/live');
check(live.body.tenants[tenant.body.id]?.hourRequests === 9, `usage metered (9 requests, got ${live.body.tenants[tenant.body.id]?.hourRequests})`);
const csv = await admin('GET', '/usage/export.csv?includeOpen=true');
check(String(csv.body).includes(`smoke-${id}`), 'usage CSV export includes the tenant');
check((await fetch(`${GW}/ui/`)).status === 200, 'admin UI served');
console.log('smoke passed');
