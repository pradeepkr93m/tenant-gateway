/**
 * Demo data: three plans, three tenants, routes to the sample upstream and one key per tenant.
 * Idempotent for plans/tenants/routes; prints freshly issued keys (dev only).
 */
import pg from 'pg';
import { generateKey, hashKey } from '../src/auth/apiKeys.js';
import { loadConfig } from '../src/config.js';

const config = loadConfig();
const upstream = process.env.SAMPLE_UPSTREAM_URL ?? 'http://localhost:9000';
const pool = new pg.Pool({ connectionString: config.databaseUrl });

await pool.query(`
  INSERT INTO gateway.plans (id, name, burst, refill_per_sec, sustained_per_min, monthly_quota, stripe_price_id) VALUES
    ('free',       'Free',       10,   1,   60,    10000,     'price_free_metered'),
    ('growth',     'Growth',     100,  20,  1200,  1000000,   'price_growth_metered'),
    ('enterprise', 'Enterprise', 1000, 200, 12000, 100000000, 'price_enterprise_metered')
  ON CONFLICT (id) DO NOTHING`);

const tenants = [
  { slug: 'acme', name: 'Acme Payments', plan: 'growth', enforcement: 'enforce', customer: 'cus_demo_acme' },
  { slug: 'globex', name: 'Globex Retail', plan: 'free', enforcement: 'shadow', customer: 'cus_demo_globex' },
  { slug: 'initech', name: 'Initech Bank', plan: 'enterprise', enforcement: 'enforce', customer: 'cus_demo_initech' },
];
for (const t of tenants) {
  await pool.query(
    `INSERT INTO gateway.tenants (slug, name, plan_id, enforcement, stripe_customer_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (slug) DO NOTHING`,
    [t.slug, t.name, t.plan, t.enforcement, t.customer],
  );
}

const routes = [
  { name: 'payments', prefix: '/v1/payments', cost: 1 },
  { name: 'echo', prefix: '/v1/echo', cost: 1 },
  { name: 'status', prefix: '/v1/status', cost: 1 },
];
for (const r of routes) {
  await pool.query(
    `INSERT INTO gateway.routes (name, path_prefix, upstream_url, strip_prefix, cost) VALUES ($1, $2, $3, true, $4)
     ON CONFLICT DO NOTHING`,
    [r.name, r.prefix, upstream + r.prefix.replace('/v1', ''), r.cost],
  );
}

for (const t of tenants) {
  const { rows } = await pool.query('SELECT id FROM gateway.tenants WHERE slug = $1', [t.slug]);
  const k = generateKey();
  await pool.query('INSERT INTO gateway.api_keys (tenant_id, prefix, key_hash, label) VALUES ($1, $2, $3, $4)', [rows[0].id, k.prefix, hashKey(config.keyPepper, k.plaintext), 'seed']);
  console.log(`${t.slug.padEnd(8)} ${t.plan.padEnd(10)} ${t.enforcement.padEnd(7)} ${k.plaintext}`);
}
await pool.end();
