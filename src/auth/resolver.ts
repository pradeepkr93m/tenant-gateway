import { createRemoteJWKSet, jwtVerify, decodeJwt, type JWTPayload } from 'jose';
import type { Issuer, KeyRecord, Store, Tenant } from '../store.js';
import { hashKey } from './apiKeys.js';
import { TtlCache } from '../cache.js';

export type Credential =
  | { type: 'api_key'; keyId: string; prefix: string }
  | { type: 'jwt'; issuer: string; subject: string | undefined };

export interface Principal {
  tenant: Tenant;
  credential: Credential;
}

export class AuthError extends Error {
  constructor(
    readonly status: 401 | 403,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Pulls the presented credential from the request. Bearer tokens with three dots are JWTs. */
export function extractCredential(headers: Record<string, string | string[] | undefined>, legacyHeader?: string):
  | { kind: 'api_key'; value: string }
  | { kind: 'jwt'; value: string }
  | null {
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const auth = first(headers['authorization']);
  if (auth) {
    const m = /^Bearer\s+(\S+)$/i.exec(auth);
    if (m?.[1]) return m[1].split('.').length === 3 ? { kind: 'jwt', value: m[1] } : { kind: 'api_key', value: m[1] };
  }
  const xKey = first(headers['x-api-key']);
  if (xKey) return { kind: 'api_key', value: xKey };
  // Compatibility: clients that already send a key in their old header keep working unchanged.
  if (legacyHeader) {
    const legacy = first(headers[legacyHeader.toLowerCase()]);
    if (legacy) return { kind: 'api_key', value: legacy };
  }
  return null;
}

interface ResolverOptions {
  pepper: string;
  cacheMs: number;
  /** Injected in tests to control time. */
  now?: () => number;
}

export class PrincipalResolver {
  private readonly keys: TtlCache<string, KeyRecord | null>;
  private readonly tenants: TtlCache<string, Tenant | null>;
  private issuers = new Map<string, { issuer: Issuer; jwks: ReturnType<typeof createRemoteJWKSet> }>();
  private readonly now: () => number;

  constructor(
    private readonly store: Store,
    private readonly opts: ResolverOptions,
  ) {
    this.now = opts.now ?? Date.now;
    this.keys = new TtlCache(opts.cacheMs, 50_000, this.now);
    this.tenants = new TtlCache(opts.cacheMs, 10_000, this.now);
  }

  async loadIssuers(): Promise<void> {
    const next = new Map<string, { issuer: Issuer; jwks: ReturnType<typeof createRemoteJWKSet> }>();
    for (const iss of await this.store.issuers()) {
      const existing = this.issuers.get(iss.issuer);
      // Keep the JWKS cache across reloads when the URI is unchanged.
      const jwks = existing && existing.issuer.jwksUri === iss.jwksUri ? existing.jwks : createRemoteJWKSet(new URL(iss.jwksUri), { cooldownDuration: 30_000, cacheMaxAge: 600_000 });
      next.set(iss.issuer, { issuer: iss, jwks });
    }
    this.issuers = next;
  }

  /** Called on pub/sub messages from the admin API (revocation, plan change). */
  invalidate(msg: string): void {
    if (msg === 'all') {
      this.keys.clear();
      this.tenants.clear();
    } else if (msg.startsWith('key:')) {
      this.keys.delete(msg.slice(4));
    } else if (msg.startsWith('tenant:')) {
      this.tenants.delete(msg.slice(7));
    } else if (msg === 'issuers') {
      void this.loadIssuers();
    }
  }

  private async tenant(id: string): Promise<Tenant> {
    let t = this.tenants.get(id);
    if (t === undefined) {
      t = await this.store.tenantById(id);
      this.tenants.set(id, t);
    }
    if (!t) throw new AuthError(401, 'unknown_tenant', 'credential does not map to a tenant');
    if (t.status !== 'active') throw new AuthError(403, 'tenant_suspended', 'tenant is suspended');
    return t;
  }

  async fromApiKey(key: string): Promise<Principal> {
    const hashHex = hashKey(this.opts.pepper, key).toString('hex');
    let rec = this.keys.get(hashHex);
    if (rec === undefined) {
      rec = await this.store.keyByHash(Buffer.from(hashHex, 'hex'));
      // Unknown keys are cached briefly so a client hammering with a bad key does not hit Postgres per call.
      this.keys.set(hashHex, rec, rec ? undefined : 5_000);
    }
    if (!rec) throw new AuthError(401, 'invalid_key', 'invalid API key');
    if (rec.revokedAt) throw new AuthError(401, 'key_revoked', 'API key has been revoked');
    // Checked per request against the cached record, so a rotation grace period ends on time.
    if (rec.expiresAt && rec.expiresAt.getTime() <= this.now()) throw new AuthError(401, 'key_expired', 'API key has expired; use the rotated key');
    return { tenant: await this.tenant(rec.tenantId), credential: { type: 'api_key', keyId: rec.id, prefix: rec.prefix } };
  }

  async fromJwt(token: string): Promise<Principal> {
    let iss: string | undefined;
    try {
      iss = decodeJwt(token).iss;
    } catch {
      throw new AuthError(401, 'invalid_token', 'malformed JWT');
    }
    const entry = iss ? this.issuers.get(iss) : undefined;
    if (!entry) throw new AuthError(401, 'unknown_issuer', 'token issuer is not trusted');
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, entry.jwks, {
        issuer: entry.issuer.issuer,
        audience: entry.issuer.audience,
        algorithms: ['RS256', 'ES256', 'PS256', 'EdDSA'],
        clockTolerance: 30,
        currentDate: new Date(this.now()),
      }));
    } catch (err) {
      throw new AuthError(401, 'invalid_token', `token rejected: ${(err as Error).message}`);
    }
    const claim = payload[entry.issuer.tenantClaim];
    let tenantId: string;
    if (entry.issuer.tenantId) {
      // A tenant's own IdP can only ever mint tokens for that tenant.
      tenantId = entry.issuer.tenantId;
      if (claim !== undefined) {
        const claimed = await this.store.tenantBySlug(String(claim));
        if (!claimed || claimed.id !== tenantId) throw new AuthError(403, 'tenant_mismatch', 'token claims a tenant its issuer does not own');
      }
    } else {
      if (typeof claim !== 'string') throw new AuthError(401, 'invalid_token', `missing ${entry.issuer.tenantClaim} claim`);
      const t = await this.store.tenantBySlug(claim);
      if (!t) throw new AuthError(401, 'unknown_tenant', 'token names an unknown tenant');
      tenantId = t.id;
    }
    return { tenant: await this.tenant(tenantId), credential: { type: 'jwt', issuer: entry.issuer.issuer, subject: payload.sub } };
  }
}
