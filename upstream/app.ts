import Fastify, { type FastifyInstance } from 'fastify';
import pg from 'pg';
import { verifyTenantSignature } from '../src/proxy/signing.js';

/**
 * Sample upstream: a tiny "payments" service behind the gateway. It
 *   1. accepts a request only if X-Gateway-Signature proves the gateway set X-Tenant-Id, and
 *   2. runs every query inside a transaction with app.tenant_id set, so Postgres RLS
 *      (migrations/002) limits rows to that tenant even if the SQL forgets a WHERE clause.
 */
export interface UpstreamOptions {
  databaseUrl: string; // must be the sample_app role (no BYPASSRLS)
  signingSecret: string;
  logLevel?: string;
}

export function buildUpstream(opts: UpstreamOptions): { app: FastifyInstance; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: opts.databaseUrl, max: 10 });
  const app = Fastify({ logger: { level: opts.logLevel ?? 'warn' } });

  // Liveness and a no-DB endpoint used by the overhead benchmark.
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/echo', async (req) => ({
    tenant: req.headers['x-tenant-id'] ?? null,
    plan: req.headers['x-tenant-plan'] ?? null,
    signed: Boolean(req.headers['x-gateway-signature']),
    sawAuthorization: req.headers.authorization !== undefined,
    sawApiKey: req.headers['x-api-key'] !== undefined,
  }));

  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/healthz' || req.url === '/echo') return;
    const tenantId = req.headers['x-tenant-id'] as string | undefined;
    const path = req.url.split('?')[0] ?? '/';
    if (!verifyTenantSignature(opts.signingSecret, req.headers['x-gateway-signature'] as string | undefined, tenantId, req.method, path)) {
      return reply.code(401).send({ error: 'requests must come through the gateway' });
    }
  });

  async function asTenant<T>(tenantId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      // set_config(..., true) is transaction-local: the pooled connection cannot leak a tenant.
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  app.get<{ Params: { code: string } }>('/status/:code', async (req, reply) => reply.code(Number(req.params.code)).send({ status: Number(req.params.code) }));

  app.get('/payments', async (req) => {
    const tenantId = req.headers['x-tenant-id'] as string;
    // Deliberately no WHERE tenant_id = ...: RLS is the guard being demonstrated.
    const rows = await asTenant(tenantId, async (c) => (await c.query('SELECT id, tenant_id, amount_minor, currency, reference FROM sample.payments ORDER BY created_at DESC LIMIT 100')).rows);
    return { tenant: tenantId, count: rows.length, payments: rows };
  });

  app.post<{ Body: { amountMinor: number; currency: string; reference: string; tenantId?: string } }>('/payments', async (req, reply) => {
    const tenantId = req.headers['x-tenant-id'] as string;
    const b = req.body;
    try {
      // A body-supplied tenantId for another tenant is rejected by the RLS WITH CHECK clause.
      const row = await asTenant(tenantId, async (c) =>
        (await c.query('INSERT INTO sample.payments (tenant_id, amount_minor, currency, reference) VALUES ($1, $2, $3, $4) RETURNING *', [b.tenantId ?? tenantId, b.amountMinor, b.currency, b.reference])).rows[0],
      );
      return reply.code(201).send(row);
    } catch (err) {
      if ((err as { code?: string }).code === '42501') return reply.code(403).send({ error: 'row violates tenant isolation policy' });
      throw err;
    }
  });

  app.addHook('onClose', async () => pool.end());
  return { app, pool };
}
