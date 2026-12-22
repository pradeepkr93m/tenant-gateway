import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Redis } from 'ioredis';
import { Agent, request } from 'undici';
import { loadConfig, type Config } from '../src/config.js';
import { createGateway, type Gateway } from '../src/gateway.js';
import { buildUpstream } from '../upstream/app.js';
import { TEST_DATABASE_URL, TEST_REDIS_URL, sampleAppUrl } from './env.js';

export const ADMIN = { authorization: 'Bearer test-admin' };

export interface Stack {
  gw: Gateway;
  url: string;
  upstreamUrl: string;
  pool: pg.Pool;
  redis: Redis;
  config: Config;
  close(): Promise<void>;
}

export interface StackOptions {
  config?: Partial<Config>;
  /** Reuse an upstream (e.g. a second gateway replica in front of the same service). */
  upstreamUrl?: string;
}

export async function startStack(opts: StackOptions = {}): Promise<Stack> {
  const config = loadConfig({
    databaseUrl: TEST_DATABASE_URL,
    redisUrl: TEST_REDIS_URL,
    adminToken: 'test-admin',
    keyPepper: 'test-pepper',
    upstreamSigningSecret: 'test-upstream-secret',
    meterFlushMs: 60_000, // tests flush explicitly
    logLevel: 'silent',
    ...opts.config,
  });
  // A non-UTC session time zone (+05:30) catches SQL that buckets by local rather than UTC hours.
  const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 10, options: '-c TimeZone=Asia/Kolkata' });
  const redis = new Redis(TEST_REDIS_URL, { commandTimeout: 2000 });
  const subscriber = new Redis(TEST_REDIS_URL);

  let upstreamUrl = opts.upstreamUrl;
  let closeUpstream = async () => undefined as void;
  if (!upstreamUrl) {
    const up = buildUpstream({ databaseUrl: sampleAppUrl(), signingSecret: config.upstreamSigningSecret, logLevel: 'silent' });
    upstreamUrl = await up.app.listen({ port: 0, host: '127.0.0.1' });
    closeUpstream = async () => {
      await up.app.close();
    };
  }

  const gw = await createGateway({ config, pool, redis, subscriber });
  const url = await gw.app.listen({ port: 0, host: '127.0.0.1' });
  return {
    gw,
    url,
    upstreamUrl,
    pool,
    redis,
    config,
    async close() {
      await gw.close();
      await closeUpstream();
      await Promise.allSettled([pool.end(), redis.quit(), subscriber.quit()]);
    },
  };
}

export async function admin<T = any>(s: Stack, method: string, url: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await s.gw.app.inject({ method: method as 'GET', url: `/admin${url}`, headers: ADMIN, ...(body !== undefined ? { payload: body as object } : {}) });
  return { status: res.statusCode, body: res.headers['content-type']?.includes('json') ? res.json() : (res.body as T) };
}

export interface PlanSpec {
  burst?: number;
  refillPerSec?: number;
  sustainedPerMin?: number;
  monthlyQuota?: number;
}

/** A fresh plan + tenant + key, isolated from every other test. */
export async function newTenant(s: Stack, plan: PlanSpec = {}, extra: { enforcement?: 'shadow' | 'enforce' } = {}) {
  const suffix = randomUUID().slice(0, 8);
  const planId = `p-${suffix}`;
  const p = await admin(s, 'PUT', `/plans/${planId}`, {
    name: planId,
    burst: plan.burst ?? 1000,
    refillPerSec: plan.refillPerSec ?? 1000,
    sustainedPerMin: plan.sustainedPerMin ?? 100_000,
    monthlyQuota: plan.monthlyQuota ?? 10_000_000,
    stripePriceId: `price_${suffix}`,
  });
  if (p.status !== 200) throw new Error(`plan: ${JSON.stringify(p.body)}`);
  const t = await admin(s, 'POST', '/tenants', { slug: `t-${suffix}`, name: `Tenant ${suffix}`, planId, enforcement: extra.enforcement ?? 'enforce', stripeCustomerId: `cus_${suffix}` });
  if (t.status !== 201) throw new Error(`tenant: ${JSON.stringify(t.body)}`);
  const k = await admin(s, 'POST', `/tenants/${t.body.id}/keys`, { label: 'test' });
  return { tenantId: t.body.id as string, slug: t.body.slug as string, planId, key: k.body.key as string, keyId: k.body.id as string };
}

/** Global routes to the sample upstream, created once per database. */
export async function ensureRoutes(s: Stack, upstreamUrl = s.upstreamUrl): Promise<void> {
  for (const [name, prefix, cost] of [['payments', '/v1/payments', 1], ['echo', '/v1/echo', 1], ['status', '/v1/status', 1], ['reports', '/v1/reports', 5]] as const) {
    const target = name === 'reports' ? '/echo' : `/${name}`;
    await s.pool.query(
      `INSERT INTO gateway.routes (name, path_prefix, upstream_url, strip_prefix, cost) VALUES ($1, $2, $3, true, $4)
       ON CONFLICT ((COALESCE(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid)), path_prefix) DO UPDATE SET upstream_url = EXCLUDED.upstream_url`,
      [name, prefix, upstreamUrl + target, cost],
    );
  }
  await s.gw.reload();
}

// macOS caps the accept backlog at 128 (kern.ipc.somaxconn), so cap client sockets below that;
// requests beyond 64 still overlap in time on the gateway, which is what the limiter tests need.
const client = new Agent({ connections: 64 });

export async function call(s: Stack, path: string, headers: Record<string, string> = {}, init: { method?: string; body?: unknown } = {}) {
  const res = await request(s.url + path, {
    method: (init.method ?? 'GET') as 'GET',
    headers: { ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    dispatcher: client,
  });
  const text = await res.body.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: res.statusCode, headers: res.headers as Record<string, string>, json, text };
}

export const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
