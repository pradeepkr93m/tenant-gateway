import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Config } from '../config.js';
import { mapPlan, type Store } from '../store.js';
import { generateKey, hashKey, legacyPrefix } from '../auth/apiKeys.js';
import type { UsageMeter } from '../metering/meter.js';
import { usageCsv } from '../metering/export.js';
import type { RouteTable } from '../proxy/router.js';

interface AdminDeps {
  config: Config;
  pool: pg.Pool;
  store: Store;
  meter: UsageMeter;
  routes: RouteTable;
  publish(msg: string): Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type Body = Record<string, any>;

function need<T>(v: T | undefined | null, what: string): T {
  if (v === undefined || v === null || v === '') throw new HttpError(400, `${what} is required`);
  return v;
}

export async function registerAdmin(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  const { config, pool, store, meter, publish } = deps;
  const token = Buffer.from(config.adminToken);

  app.addHook('onRequest', async (req, reply) => {
    const auth = req.headers.authorization ?? '';
    const given = Buffer.from(auth.startsWith('Bearer ') ? auth.slice(7) : '');
    if (given.length !== token.length || !timingSafeEqual(given, token)) {
      return reply.code(401).send({ error: 'admin token required' });
    }
  });

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
    if (err.code === '23505') return reply.code(409).send({ error: 'already exists' });
    if (err.code === '23503' || err.code === '23514' || err.code === '22P02' || err.code === '22003') return reply.code(400).send({ error: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    app.log.error({ err }, 'admin error');
    return reply.code(500).send({ error: 'internal error' });
  });

  // ---- plans ---------------------------------------------------------------------------
  app.get('/plans', async () => (await pool.query('SELECT * FROM gateway.plans ORDER BY monthly_quota')).rows.map(mapPlan));

  app.put<{ Params: { id: string }; Body: Body }>('/plans/:id', async (req) => {
    const b = req.body ?? {};
    const { rows } = await pool.query(
      `INSERT INTO gateway.plans (id, name, burst, refill_per_sec, sustained_per_min, monthly_quota, stripe_price_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, burst = EXCLUDED.burst, refill_per_sec = EXCLUDED.refill_per_sec,
         sustained_per_min = EXCLUDED.sustained_per_min, monthly_quota = EXCLUDED.monthly_quota, stripe_price_id = EXCLUDED.stripe_price_id
       RETURNING *`,
      [req.params.id, need(b.name, 'name'), need(b.burst, 'burst'), need(b.refillPerSec, 'refillPerSec'), need(b.sustainedPerMin, 'sustainedPerMin'), need(b.monthlyQuota, 'monthlyQuota'), b.stripePriceId ?? null],
    );
    await publish('all'); // cached tenants embed their plan
    return mapPlan(rows[0]);
  });

  // ---- tenants -------------------------------------------------------------------------
  app.get('/tenants', async () => {
    const tenants = await store.listTenants();
    const { rows } = await pool.query(
      `SELECT tenant_id, count(*) FILTER (WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()))::int AS active_keys
         FROM gateway.api_keys GROUP BY tenant_id`,
    );
    const counts = new Map(rows.map((r) => [r.tenant_id, r.active_keys]));
    return tenants.map((t) => ({ ...t, activeKeys: counts.get(t.id) ?? 0 }));
  });

  app.post<{ Body: Body }>('/tenants', async (req, reply) => {
    const b = req.body ?? {};
    const { rows } = await pool.query(
      `INSERT INTO gateway.tenants (slug, name, plan_id, enforcement, stripe_customer_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [need(b.slug, 'slug'), need(b.name, 'name'), need(b.planId, 'planId'), b.enforcement ?? 'shadow', b.stripeCustomerId ?? null],
    );
    return reply.code(201).send(await store.tenantById(rows[0].id));
  });

  app.patch<{ Params: { id: string }; Body: Body }>('/tenants/:id', async (req) => {
    const b = req.body ?? {};
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [field, col] of [['planId', 'plan_id'], ['enforcement', 'enforcement'], ['status', 'status'], ['stripeCustomerId', 'stripe_customer_id'], ['name', 'name']] as const) {
      if (b[field] !== undefined) {
        vals.push(b[field]);
        sets.push(`${col} = $${vals.length}`);
      }
    }
    if (!sets.length) throw new HttpError(400, 'nothing to update');
    vals.push(req.params.id);
    const res = await pool.query(`UPDATE gateway.tenants SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
    if (!res.rowCount) throw new HttpError(404, 'tenant not found');
    await publish(`tenant:${req.params.id}`);
    return store.tenantById(req.params.id);
  });

  /**
   * Shadow-mode readiness: how many calls would have been 429 had the tenant been enforced.
   * This is the evidence for flipping a tenant to 'enforce' (or for moving it up a plan first).
   */
  app.get<{ Params: { id: string }; Querystring: { days?: string } }>('/tenants/:id/readiness', async (req) => {
    const days = Math.min(90, Math.max(1, Number(req.query.days ?? 7)));
    const { rows } = await pool.query(
      `SELECT route, SUM(requests)::bigint AS requests, SUM(shadow_limited)::bigint AS would_limit,
              MAX(shadow_limited)::bigint AS worst_hour
         FROM gateway.usage_hourly WHERE tenant_id = $1 AND hour >= now() - make_interval(days => $2)
        GROUP BY route ORDER BY route`,
      [req.params.id, days],
    );
    const tenant = await store.tenantById(req.params.id);
    if (!tenant) throw new HttpError(404, 'tenant not found');
    const total = rows.reduce((s, r) => s + Number(r.requests), 0);
    const wouldLimit = rows.reduce((s, r) => s + Number(r.would_limit), 0);
    return {
      tenant: tenant.slug,
      enforcement: tenant.enforcement,
      plan: tenant.plan.id,
      days,
      requests: total,
      wouldLimit,
      wouldLimitRatio: total ? wouldLimit / total : 0,
      routes: rows.map((r) => ({ route: r.route, requests: Number(r.requests), wouldLimit: Number(r.would_limit), worstHour: Number(r.worst_hour) })),
      recommendation:
        total === 0 ? 'no traffic yet' : wouldLimit === 0 ? 'safe to enforce' : wouldLimit / total < 0.001 ? 'enforce; tell the tenant about the few bursts first' : 'raise the plan or fix client retries before enforcing',
    };
  });

  // ---- keys ----------------------------------------------------------------------------
  app.get<{ Params: { id: string } }>('/tenants/:id/keys', async (req) => {
    const { rows } = await pool.query(
      `SELECT id, prefix, label, source, created_at, expires_at, revoked_at, last_used_at, rotated_to
         FROM gateway.api_keys WHERE tenant_id = $1 ORDER BY created_at DESC`,
      [req.params.id],
    );
    const now = Date.now();
    return rows.map((r) => ({
      id: r.id,
      prefix: r.prefix,
      label: r.label,
      source: r.source,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      revokedAt: r.revoked_at,
      lastUsedAt: r.last_used_at,
      rotatedTo: r.rotated_to,
      state: r.revoked_at ? 'revoked' : r.expires_at && r.expires_at.getTime() <= now ? 'expired' : r.expires_at ? 'rotating' : 'active',
    }));
  });

  async function insertKey(client: pg.PoolClient | pg.Pool, tenantId: string, label: string) {
    const k = generateKey();
    const { rows } = await client.query(
      'INSERT INTO gateway.api_keys (tenant_id, prefix, key_hash, label) VALUES ($1, $2, $3, $4) RETURNING id, created_at',
      [tenantId, k.prefix, hashKey(config.keyPepper, k.plaintext), label],
    );
    // Clear a possible negative-cache entry from someone probing this exact key (practically never).
    await publish(`key:${hashKey(config.keyPepper, k.plaintext).toString('hex')}`);
    return { id: rows[0].id as string, prefix: k.prefix, key: k.plaintext, createdAt: rows[0].created_at };
  }

  app.post<{ Params: { id: string }; Body: Body }>('/tenants/:id/keys', async (req, reply) => {
    const created = await insertKey(pool, req.params.id, String(req.body?.label ?? ''));
    return reply.code(201).send({ ...created, note: 'store this key now; it is not retrievable later' });
  });

  /**
   * Import a key a client already uses with the legacy system. The client keeps sending the same
   * secret (optionally in its old header, see LEGACY_KEY_HEADER), so cut-over is a DNS/base-URL
   * change with no credential change.
   */
  app.post<{ Params: { id: string }; Body: Body }>('/tenants/:id/keys/import', async (req, reply) => {
    const key = String(need(req.body?.key, 'key'));
    if (key.length < 24) throw new HttpError(400, 'refusing to import a key shorter than 24 characters');
    const hash = hashKey(config.keyPepper, key);
    const { rows } = await pool.query(
      `INSERT INTO gateway.api_keys (tenant_id, prefix, key_hash, label, source) VALUES ($1, $2, $3, $4, 'imported') RETURNING id`,
      [req.params.id, legacyPrefix(key), hash, String(req.body?.label ?? 'imported')],
    );
    await publish(`key:${hash.toString('hex')}`);
    return reply.code(201).send({ id: rows[0].id, prefix: legacyPrefix(key) });
  });

  /** Rotation: issue a new key; the old one keeps working for `graceSeconds`, then expires. */
  app.post<{ Params: { id: string }; Body: Body }>('/keys/:id/rotate', async (req, reply) => {
    const grace = Math.max(0, Math.min(30 * 86400, Number(req.body?.graceSeconds ?? 86400)));
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT tenant_id, label, key_hash, revoked_at, expires_at FROM gateway.api_keys WHERE id = $1 FOR UPDATE',
        [req.params.id],
      );
      const old = rows[0];
      if (!old) throw new HttpError(404, 'key not found');
      if (old.revoked_at) throw new HttpError(409, 'key is revoked');
      if (old.expires_at && old.expires_at.getTime() <= Date.now()) throw new HttpError(409, 'key already expired');
      const created = await insertKey(client, old.tenant_id, old.label ? `${old.label} (rotated)` : 'rotated');
      // LEAST: rotating twice never extends the old key's life.
      await client.query(
        `UPDATE gateway.api_keys SET expires_at = LEAST(COALESCE(expires_at, 'infinity'), now() + make_interval(secs => $2)), rotated_to = $3 WHERE id = $1`,
        [req.params.id, grace, created.id],
      );
      await client.query('COMMIT');
      await publish(`key:${old.key_hash.toString('hex')}`);
      return reply.code(201).send({ ...created, oldKeyId: req.params.id, oldKeyExpiresInSeconds: grace });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  app.post<{ Params: { id: string } }>('/keys/:id/revoke', async (req) => {
    const { rows } = await pool.query(
      'UPDATE gateway.api_keys SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1 RETURNING key_hash, revoked_at',
      [req.params.id],
    );
    if (!rows[0]) throw new HttpError(404, 'key not found');
    await publish(`key:${rows[0].key_hash.toString('hex')}`);
    return { id: req.params.id, revokedAt: rows[0].revoked_at };
  });

  // ---- routes & issuers ----------------------------------------------------------------
  app.get('/routes', async () => deps.routes.all());

  app.post<{ Body: Body }>('/routes', async (req, reply) => {
    const b = req.body ?? {};
    const url = new URL(String(need(b.upstreamUrl, 'upstreamUrl')));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new HttpError(400, 'upstreamUrl must be http(s)');
    const { rows } = await pool.query(
      `INSERT INTO gateway.routes (name, tenant_id, path_prefix, upstream_url, strip_prefix, cost, burst_override, sustained_override)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [need(b.name, 'name'), b.tenantId ?? null, need(b.pathPrefix, 'pathPrefix'), url.toString(), b.stripPrefix ?? false, b.cost ?? 1, b.burstOverride ?? null, b.sustainedOverride ?? null],
    );
    await publish('routes');
    return reply.code(201).send({ id: rows[0].id });
  });

  app.delete<{ Params: { id: string } }>('/routes/:id', async (req, reply) => {
    await pool.query('DELETE FROM gateway.routes WHERE id = $1', [req.params.id]);
    await publish('routes');
    return reply.code(204).send();
  });

  app.post<{ Body: Body }>('/issuers', async (req, reply) => {
    const b = req.body ?? {};
    const { rows } = await pool.query(
      `INSERT INTO gateway.oauth_issuers (issuer, jwks_uri, audience, tenant_id, tenant_claim) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (issuer) DO UPDATE SET jwks_uri = EXCLUDED.jwks_uri, audience = EXCLUDED.audience, tenant_id = EXCLUDED.tenant_id, tenant_claim = EXCLUDED.tenant_claim
       RETURNING id`,
      [need(b.issuer, 'issuer'), need(b.jwksUri, 'jwksUri'), need(b.audience, 'audience'), b.tenantId ?? null, b.tenantClaim ?? 'tenant'],
    );
    await publish('issuers');
    return reply.code(201).send({ id: rows[0].id });
  });

  // ---- usage ---------------------------------------------------------------------------
  /** Month-to-date and current-hour totals per tenant, including this replica's unflushed counts. */
  app.get('/usage/live', async () => {
    const { rows } = await pool.query(
      `SELECT tenant_id,
              SUM(units) FILTER (WHERE hour >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::bigint AS mtd_units,
              SUM(requests) FILTER (WHERE hour = date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::bigint AS hour_requests,
              SUM(limited) FILTER (WHERE hour = date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::bigint AS hour_limited,
              SUM(shadow_limited) FILTER (WHERE hour = date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::bigint AS hour_shadow_limited
         FROM gateway.usage_hourly WHERE hour >= now() - interval '32 days' GROUP BY tenant_id`,
    );
    const out = new Map<string, { mtdUnits: number; hourRequests: number; hourLimited: number; hourShadowLimited: number }>();
    for (const r of rows) {
      out.set(r.tenant_id, { mtdUnits: Number(r.mtd_units ?? 0), hourRequests: Number(r.hour_requests ?? 0), hourLimited: Number(r.hour_limited ?? 0), hourShadowLimited: Number(r.hour_shadow_limited ?? 0) });
    }
    for (const b of meter.snapshot()) {
      const o = out.get(b.tenantId) ?? { mtdUnits: 0, hourRequests: 0, hourLimited: 0, hourShadowLimited: 0 };
      o.mtdUnits += b.units;
      o.hourRequests += b.requests;
      o.hourLimited += b.limited;
      o.hourShadowLimited += b.shadowLimited;
      out.set(b.tenantId, o);
    }
    return {
      at: new Date().toISOString(),
      tenants: Object.fromEntries(out),
      // Requests per second over the last 60 s on this replica, per tenant.
      perSecond: meter.recentRates(),
    };
  });

  app.get<{ Querystring: { tenantId?: string; hours?: string } }>('/usage/hourly', async (req) => {
    const hours = Math.min(24 * 62, Math.max(1, Number(req.query.hours ?? 24)));
    const { rows } = await pool.query(
      `SELECT tenant_id, route, hour, requests, billable, units, limited, shadow_limited, errors FROM gateway.usage_hourly
        WHERE hour >= now() - make_interval(hours => $1) AND ($2::uuid IS NULL OR tenant_id = $2) ORDER BY hour, tenant_id, route`,
      [hours, req.query.tenantId ?? null],
    );
    return rows;
  });

  app.get<{ Querystring: { month?: string; granularity?: string; includeOpen?: string } }>('/usage/export.csv', async (req, reply) => {
    const month = req.query.month ?? new Date().toISOString().slice(0, 7);
    const granularity = req.query.granularity === 'month' ? 'month' : 'hour';
    try {
      const csv = await usageCsv(pool, { month, granularity, closedOnly: req.query.includeOpen !== 'true' });
      return reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="usage-${month}-${granularity}.csv"`).send(csv);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  });
}
