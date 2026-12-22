import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { admin, bearer, call, ensureRoutes, newTenant, startStack, type Stack } from './stack.js';
import { hourOf } from '../src/metering/meter.js';
import { usageCsv } from '../src/metering/export.js';

let s: Stack;

beforeAll(async () => {
  s = await startStack();
  await ensureRoutes(s);
});
afterAll(async () => {
  await s.close();
});

async function usage(tenantId: string) {
  const { rows } = await s.pool.query(
    `SELECT route, SUM(requests)::int AS requests, SUM(billable)::int AS billable, SUM(units)::int AS units,
            SUM(limited)::int AS limited, SUM(shadow_limited)::int AS shadow_limited, SUM(errors)::int AS errors
       FROM gateway.usage_hourly WHERE tenant_id = $1 GROUP BY route`,
    [tenantId],
  );
  return Object.fromEntries(rows.map((r) => [r.route, r]));
}

describe('enforcement end to end', () => {
  it('200 concurrent calls with burst 150: exactly 150 pass, 50 get 429 with Retry-After, all metered', async () => {
    const t = await newTenant(s, { burst: 150, refillPerSec: 0.001 });
    const res = await Promise.all(Array.from({ length: 200 }, () => call(s, '/v1/echo', bearer(t.key))));
    const ok = res.filter((r) => r.status === 200);
    const limited = res.filter((r) => r.status === 429);
    expect(ok).toHaveLength(150);
    expect(limited).toHaveLength(50);
    for (const r of limited) {
      expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(r.headers['ratelimit-remaining']).toBe('0');
      expect(r.json.title).toBe('rate_limited');
    }
    expect(ok[0]!.headers['ratelimit-limit']).toBeDefined();
    expect(ok[0]!.headers['ratelimit-policy']).toMatch(/;w=60;burst=150$/);

    // Nothing is in Postgres until the async meter flushes: metering is off the hot path.
    expect(await usage(t.tenantId)).toEqual({});
    await s.gw.meter.flush();
    expect((await usage(t.tenantId)).echo).toMatchObject({ requests: 200, billable: 150, units: 150, limited: 50, shadow_limited: 0 });
  });

  it('bills route cost in units and enforces the monthly quota with 429 quota_exceeded', async () => {
    const t = await newTenant(s, { monthlyQuota: 12 });
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await call(s, '/v1/reports', bearer(t.key))).status); // cost 5
    expect(statuses).toEqual([200, 200, 429, 429]);
    const last = await call(s, '/v1/echo', bearer(t.key)); // cost 1: 10 + 1 <= 12
    expect(last.status).toBe(200);
    expect(last.headers['x-quota-remaining']).toBe('1');
    const over = await call(s, '/v1/reports', bearer(t.key));
    expect(over.json.title).toBe('quota_exceeded');
    await s.gw.meter.flush();
    const u = await usage(t.tenantId);
    expect(u.reports).toMatchObject({ requests: 5, billable: 2, units: 10, limited: 3 });
    expect(u.echo).toMatchObject({ units: 1 });
  });

  it('does not bill upstream 5xx; 4xx from the upstream is billable', async () => {
    const t = await newTenant(s);
    expect((await call(s, '/v1/status/503', bearer(t.key))).status).toBe(503);
    expect((await call(s, '/v1/status/404', bearer(t.key))).status).toBe(404);
    expect((await call(s, '/v1/status/200', bearer(t.key))).status).toBe(200);
    await s.gw.meter.flush();
    expect((await usage(t.tenantId)).status).toMatchObject({ requests: 3, billable: 2, errors: 1 });
  });
});

describe('shadow mode (migration)', () => {
  it('forwards over-limit calls, flags them, and reports would-be 429s', async () => {
    const t = await newTenant(s, { burst: 20, refillPerSec: 0.001 }, { enforcement: 'shadow' });
    const res = await Promise.all(Array.from({ length: 50 }, () => call(s, '/v1/echo', bearer(t.key))));
    expect(res.every((r) => r.status === 200)).toBe(true);
    const flagged = res.filter((r) => r.headers['x-ratelimit-shadow']);
    expect(flagged).toHaveLength(30);
    expect(flagged.every((r) => r.headers['retry-after'] === undefined)).toBe(true);
    await s.gw.meter.flush();
    expect((await usage(t.tenantId)).echo).toMatchObject({ requests: 50, billable: 50, shadow_limited: 30, limited: 0 });

    const ready = await admin(s, 'GET', `/tenants/${t.tenantId}/readiness`);
    expect(ready.body).toMatchObject({ enforcement: 'shadow', requests: 50, wouldLimit: 30 });
    expect(ready.body.recommendation).toMatch(/raise the plan/);

    // Flip to enforce: the same traffic is now limited, with no client change.
    await admin(s, 'PATCH', `/tenants/${t.tenantId}`, { enforcement: 'enforce' });
    expect((await call(s, '/v1/echo', bearer(t.key))).status).toBe(429);
  });
});

describe('usage meter', () => {
  it('a retried flush batch is applied once (idempotent)', async () => {
    const t = await newTenant(s);
    const row = { tenantId: t.tenantId, route: 'echo', hour: hourOf(new Date()), requests: 7, billable: 7, units: 7, limited: 0, shadowLimited: 0, errors: 0 };
    expect(await s.gw.meter.writeBatch(`test-${t.tenantId}`, [row])).toBe(true);
    expect(await s.gw.meter.writeBatch(`test-${t.tenantId}`, [row])).toBe(false);
    expect((await usage(t.tenantId)).echo).toMatchObject({ requests: 7 });
  });

  it('keeps counts when a flush fails and writes them on the next one', async () => {
    const t = await newTenant(s);
    for (let i = 0; i < 5; i++) await call(s, '/v1/echo', bearer(t.key));
    const meter = s.gw.meter;
    const orig = meter.writeBatch.bind(meter);
    let failures = 1;
    meter.writeBatch = async (...args) => {
      if (failures-- > 0) throw new Error('postgres down');
      return orig(...args);
    };
    await expect(meter.flush()).rejects.toThrow('postgres down');
    expect(meter.snapshot().find((b) => b.tenantId === t.tenantId)?.requests).toBe(5);
    await call(s, '/v1/echo', bearer(t.key));
    await meter.flush();
    meter.writeBatch = orig;
    expect((await usage(t.tenantId)).echo).toMatchObject({ requests: 6, billable: 6 });
  });

  it('merges unflushed counts into the live view', async () => {
    const t = await newTenant(s);
    for (let i = 0; i < 3; i++) await call(s, '/v1/echo', bearer(t.key));
    await s.gw.meter.flush(); // 3 in Postgres ...
    for (let i = 0; i < 2; i++) await call(s, '/v1/echo', bearer(t.key)); // ... 2 still in memory
    const live = await admin(s, 'GET', '/usage/live');
    expect(live.body.tenants[t.tenantId]).toMatchObject({ hourRequests: 5, mtdUnits: 5 });
    expect(live.body.perSecond[t.tenantId].reduce((a: number, b: number) => a + b, 0)).toBe(5);
  });
});

describe('usage CSV export', () => {
  it('exports only closed hours, with deterministic identifiers for idempotent billing import', async () => {
    const t = await newTenant(s);
    const now = new Date('2031-03-15T10:20:00Z');
    const rows = [
      ['2031-03-15T08:00:00Z', 'echo', 10],
      ['2031-03-15T08:00:00Z', 'reports', 5],
      ['2031-03-15T09:00:00Z', 'echo', 4],
      ['2031-03-15T10:00:00Z', 'echo', 99], // the open hour: excluded
      ['2031-02-28T23:00:00Z', 'echo', 1000], // previous month: excluded
    ] as const;
    for (const [hour, route, units] of rows) {
      await s.pool.query('INSERT INTO gateway.usage_hourly (tenant_id, route, hour, requests, billable, units) VALUES ($1, $2, $3, $4, $4, $4)', [t.tenantId, route, hour, units]);
    }
    const csv = await usageCsv(s.pool, { month: '2031-03', granularity: 'hour', now });
    const lines = csv.trim().split('\n').filter((l, i) => i === 0 || l.includes(t.slug));
    expect(lines[0]).toBe('event_name,tenant_id,tenant_slug,stripe_customer_id,stripe_price_id,period_start,period_end,value,billable_calls,limited_calls,final,identifier');
    expect(lines.slice(1)).toEqual([
      `api_units,${t.tenantId},${t.slug},cus_${t.slug.slice(2)},price_${t.slug.slice(2)},2031-03-15T08:00:00.000Z,2031-03-15T09:00:00.000Z,15,15,0,true,tgw:${t.slug}:hour:2031-03-15T08:00:00.000Z`,
      `api_units,${t.tenantId},${t.slug},cus_${t.slug.slice(2)},price_${t.slug.slice(2)},2031-03-15T09:00:00.000Z,2031-03-15T10:00:00.000Z,4,4,0,true,tgw:${t.slug}:hour:2031-03-15T09:00:00.000Z`,
    ]);

    const monthly = (await usageCsv(s.pool, { month: '2031-03', granularity: 'month', now })).split('\n').find((l) => l.includes(t.slug))!;
    expect(monthly).toContain(',19,19,0,false,'); // month still open: not final
    const after = (await usageCsv(s.pool, { month: '2031-03', granularity: 'month', now: new Date('2031-04-02T00:00:00Z') })).split('\n').find((l) => l.includes(t.slug))!;
    expect(after).toContain(',118,118,0,true,');

    const http = await admin(s, 'GET', '/usage/export.csv?month=2031-03&granularity=hour');
    expect(http.status).toBe(200);
    expect((await admin(s, 'GET', '/usage/export.csv?month=bad')).status).toBe(400);
  });
});

describe('admin API', () => {
  it('requires the admin token', async () => {
    const res = await s.gw.app.inject({ method: 'GET', url: '/admin/tenants' });
    expect(res.statusCode).toBe(401);
    const wrong = await s.gw.app.inject({ method: 'GET', url: '/admin/tenants', headers: { authorization: 'Bearer nope' } });
    expect(wrong.statusCode).toBe(401);
  });

  it('a plan change applies to cached tenants immediately', async () => {
    const t = await newTenant(s, { burst: 1, refillPerSec: 0.001 });
    expect((await call(s, '/v1/echo', bearer(t.key))).status).toBe(200);
    expect((await call(s, '/v1/echo', bearer(t.key))).status).toBe(429);
    await admin(s, 'PUT', `/plans/${t.planId}`, { name: 'bigger', burst: 100, refillPerSec: 100, sustainedPerMin: 1000, monthlyQuota: 1000 });
    // the bucket keeps its state but the new capacity/refill apply on the next call
    await new Promise((r) => setTimeout(r, 50));
    expect((await call(s, '/v1/echo', bearer(t.key))).status).toBe(200);
  });
});
