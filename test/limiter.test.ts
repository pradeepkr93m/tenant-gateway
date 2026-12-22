import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { RateLimiter, quotaPeriod, rateLimitHeaders, type LimitPolicy } from '../src/limiter/limiter.js';
import { TEST_REDIS_URL } from './env.js';
import { sleep } from './stack.js';

// Several connections stand in for several gateway replicas hitting the same Redis.
const REPLICAS = 4;
let clients: Redis[];
let limiters: RateLimiter[];

const policy = (p: Partial<LimitPolicy>): LimitPolicy => ({
  burst: 1_000_000,
  refillPerSec: 1_000_000,
  sustainedPerWindow: 1_000_000,
  windowMs: 60_000,
  monthlyQuota: 1_000_000_000,
  ...p,
});

async function hammer(n: number, tenant: string, route: string, cost: number, p: LimitPolicy) {
  const results = await Promise.all(Array.from({ length: n }, (_, i) => limiters[i % REPLICAS]!.check(tenant, route, cost, p)));
  return { allowed: results.filter((r) => r.allowed).length, results };
}

beforeAll(() => {
  clients = Array.from({ length: REPLICAS }, () => new Redis(TEST_REDIS_URL));
  limiters = clients.map((c) => new RateLimiter(c));
});
afterAll(async () => {
  await Promise.all(clients.map((c) => c.quit()));
});

describe('limiter correctness under concurrency', () => {
  it('token bucket: exactly `burst` of 1000 concurrent requests pass across replicas', async () => {
    const { allowed, results } = await hammer(1000, randomUUID(), 'payments', 1, policy({ burst: 50, refillPerSec: 0.001 }));
    expect(allowed).toBe(50);
    expect(results.filter((r) => !r.allowed).every((r) => r.reason === 'burst')).toBe(true);
  });

  it('sliding window: exactly the sustained limit passes when burst is not the constraint', async () => {
    const { allowed, results } = await hammer(500, randomUUID(), 'payments', 1, policy({ sustainedPerWindow: 120 }));
    expect(allowed).toBe(120);
    const denied = results.filter((r) => !r.allowed);
    expect(denied.every((r) => r.reason === 'sustained')).toBe(true);
    // Retry-After points into the future but never past two windows.
    expect(denied.every((r) => r.retryAfterMs > 0 && r.retryAfterMs <= 120_000)).toBe(true);
  });

  it('monthly quota counts units (route cost), not calls', async () => {
    const tenant = randomUUID();
    const p = policy({ monthlyQuota: 25 });
    const { allowed } = await hammer(100, tenant, 'reports', 2, p); // 12 x 2 = 24 units
    expect(allowed).toBe(12);
    const last = await limiters[0]!.check(tenant, 'echo', 1, p); // 1 unit left, on any route
    expect(last.allowed).toBe(true);
    expect(last.quotaRemaining).toBe(0);
    const over = await limiters[1]!.check(tenant, 'echo', 1, p);
    expect(over).toMatchObject({ allowed: false, reason: 'quota' });
    expect(over.retryAfterMs).toBeGreaterThan(0);
  });

  it('is all-or-nothing: a request denied by the window consumes no burst tokens', async () => {
    const tenant = randomUUID();
    const p = policy({ burst: 5, refillPerSec: 0.001, sustainedPerWindow: 3 });
    const { allowed } = await hammer(10, tenant, 'payments', 1, p);
    expect(allowed).toBe(3);
    const [tb] = RateLimiter.keys(tenant, 'payments', quotaPeriod().period);
    expect(Math.floor(Number(await clients[0]!.hget(tb, 't')))).toBe(2);
    const q = RateLimiter.keys(tenant, 'payments', quotaPeriod().period)[2];
    expect(Number(await clients[0]!.get(q))).toBe(3);
  });

  it('refills the bucket over time and reports an accurate Retry-After', async () => {
    const tenant = randomUUID();
    const p = policy({ burst: 2, refillPerSec: 20 });
    await hammer(2, tenant, 'payments', 1, p);
    const denied = await limiters[0]!.check(tenant, 'payments', 1, p);
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe('burst');
    expect(denied.retryAfterMs).toBeGreaterThan(0);
    expect(denied.retryAfterMs).toBeLessThanOrEqual(50);
    await sleep(denied.retryAfterMs + 30);
    expect((await limiters[0]!.check(tenant, 'payments', 1, p)).allowed).toBe(true);
  });

  it('keeps tenants and routes independent', async () => {
    const a = randomUUID();
    const b = randomUUID();
    const p = policy({ burst: 5, refillPerSec: 0.001 });
    expect((await hammer(20, a, 'payments', 1, p)).allowed).toBe(5);
    expect((await hammer(20, b, 'payments', 1, p)).allowed).toBe(5);
    expect((await hammer(20, a, 'echo', 1, p)).allowed).toBe(5);
  });

  it('uses the {tenant} hash tag on every key so the script is Redis Cluster safe', () => {
    const keys = RateLimiter.keys('t1', 'payments', '202612');
    expect(keys.every((k) => k.includes('{t:t1}'))).toBe(true);
  });

  it('builds standard RateLimit-* headers and Retry-After only on denial', async () => {
    const tenant = randomUUID();
    const p = policy({ burst: 3, refillPerSec: 0.001, sustainedPerWindow: 100 });
    const ok = await limiters[0]!.check(tenant, 'payments', 1, p);
    const h = rateLimitHeaders(p, ok);
    expect(h).toMatchObject({ 'ratelimit-limit': '100', 'ratelimit-remaining': '2', 'ratelimit-policy': '100;w=60;burst=3' });
    expect(h['retry-after']).toBeUndefined();
    await hammer(2, tenant, 'payments', 1, p);
    const denied = rateLimitHeaders(p, await limiters[0]!.check(tenant, 'payments', 1, p));
    expect(denied['ratelimit-remaining']).toBe('0');
    expect(Number(denied['retry-after'])).toBeGreaterThanOrEqual(1);
  });
});
