import type pg from 'pg';

export interface Plan {
  id: string;
  name: string;
  burst: number;
  refillPerSec: number;
  sustainedPerMin: number;
  monthlyQuota: number;
  stripePriceId: string | null;
}

export type Enforcement = 'shadow' | 'enforce';

export interface Tenant {
  id: string;
  slug: string;
  name: string;
  status: 'active' | 'suspended';
  enforcement: Enforcement;
  stripeCustomerId: string | null;
  plan: Plan;
}

export interface KeyRecord {
  id: string;
  tenantId: string;
  prefix: string;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

export interface Route {
  id: string;
  name: string;
  tenantId: string | null;
  pathPrefix: string;
  upstreamUrl: string;
  stripPrefix: boolean;
  cost: number;
  burstOverride: number | null;
  sustainedOverride: number | null;
}

export interface Issuer {
  id: string;
  issuer: string;
  jwksUri: string;
  audience: string;
  tenantId: string | null;
  tenantClaim: string;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export const mapPlan = (r: any): Plan => ({
  id: r.id,
  name: r.name,
  burst: Number(r.burst),
  refillPerSec: Number(r.refill_per_sec),
  sustainedPerMin: Number(r.sustained_per_min),
  monthlyQuota: Number(r.monthly_quota),
  stripePriceId: r.stripe_price_id ?? null,
});

const mapRoute = (r: any): Route => ({
  id: r.id,
  name: r.name,
  tenantId: r.tenant_id,
  pathPrefix: r.path_prefix,
  upstreamUrl: r.upstream_url,
  stripPrefix: r.strip_prefix,
  cost: Number(r.cost),
  burstOverride: r.burst_override === null ? null : Number(r.burst_override),
  sustainedOverride: r.sustained_override === null ? null : Number(r.sustained_override),
});

const TENANT_SELECT = `
  SELECT t.id, t.slug, t.name, t.status, t.enforcement, t.stripe_customer_id,
         p.id AS p_id, p.name AS p_name, p.burst, p.refill_per_sec, p.sustained_per_min, p.monthly_quota, p.stripe_price_id
    FROM gateway.tenants t JOIN gateway.plans p ON p.id = t.plan_id`;

const mapTenant = (r: any): Tenant => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  status: r.status,
  enforcement: r.enforcement,
  stripeCustomerId: r.stripe_customer_id,
  plan: mapPlan({ ...r, id: r.p_id, name: r.p_name }),
});

export class Store {
  constructor(readonly pool: pg.Pool) {}

  async keyByHash(hash: Buffer): Promise<KeyRecord | null> {
    const { rows } = await this.pool.query(
      'SELECT id, tenant_id, prefix, expires_at, revoked_at FROM gateway.api_keys WHERE key_hash = $1',
      [hash],
    );
    const r = rows[0];
    return r ? { id: r.id, tenantId: r.tenant_id, prefix: r.prefix, expiresAt: r.expires_at, revokedAt: r.revoked_at } : null;
  }

  async tenantById(id: string): Promise<Tenant | null> {
    const { rows } = await this.pool.query(`${TENANT_SELECT} WHERE t.id = $1`, [id]);
    return rows[0] ? mapTenant(rows[0]) : null;
  }

  async tenantBySlug(slug: string): Promise<Tenant | null> {
    const { rows } = await this.pool.query(`${TENANT_SELECT} WHERE t.slug = $1`, [slug]);
    return rows[0] ? mapTenant(rows[0]) : null;
  }

  async listTenants(): Promise<Tenant[]> {
    const { rows } = await this.pool.query(`${TENANT_SELECT} ORDER BY t.created_at`);
    return rows.map(mapTenant);
  }

  async routes(): Promise<Route[]> {
    const { rows } = await this.pool.query('SELECT * FROM gateway.routes');
    return rows.map(mapRoute);
  }

  async issuers(): Promise<Issuer[]> {
    const { rows } = await this.pool.query('SELECT * FROM gateway.oauth_issuers');
    return rows.map((r) => ({
      id: r.id,
      issuer: r.issuer,
      jwksUri: r.jwks_uri,
      audience: r.audience,
      tenantId: r.tenant_id,
      tenantClaim: r.tenant_claim,
    }));
  }

  async touchKeys(ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.pool.query('UPDATE gateway.api_keys SET last_used_at = now() WHERE id = ANY($1::uuid[])', [ids]);
  }
}
