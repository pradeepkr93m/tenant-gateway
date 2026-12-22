import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { request } from 'undici';
import { admin, bearer, call, ensureRoutes, newTenant, startStack, type Stack } from './stack.js';
import { sampleAppUrl } from './env.js';
import { signTenant } from '../src/proxy/signing.js';

let s: Stack;
let jwks: Server;
let jwksUrl: string;
let keyPair: Awaited<ReturnType<typeof generateKeyPair>>;

beforeAll(async () => {
  s = await startStack();
  await ensureRoutes(s);
  keyPair = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(keyPair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  jwks = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));
  jwksUrl = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/.well-known/jwks.json`;
});
afterAll(async () => {
  await s.close();
  jwks.close();
});

const mint = (claims: Record<string, unknown>, opts: { iss: string; aud: string; exp?: string }) =>
  new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(opts.iss).setAudience(opts.aud).setSubject('client-1').setIssuedAt().setExpirationTime(opts.exp ?? '5m').sign(keyPair.privateKey);

describe('tenant isolation', () => {
  it('overwrites a client-sent X-Tenant-Id with the verified tenant', async () => {
    const a = await newTenant(s);
    const b = await newTenant(s);
    const r = await call(s, '/v1/echo', { ...bearer(a.key), 'x-tenant-id': b.tenantId, 'x-tenant-plan': 'enterprise', 'x-gateway-signature': 'forged' });
    expect(r.status).toBe(200);
    expect(r.json.tenant).toBe(a.tenantId);
    expect(r.json.plan).toBe(a.planId);
  });

  it('does not forward gateway credentials to the upstream', async () => {
    const a = await newTenant(s);
    expect((await call(s, '/v1/echo', bearer(a.key))).json).toMatchObject({ sawAuthorization: false, sawApiKey: false, signed: true });
    expect((await call(s, '/v1/echo', { 'x-api-key': a.key })).json).toMatchObject({ sawApiKey: false });
  });

  it('Postgres RLS in the upstream returns only the calling tenant’s rows', async () => {
    const a = await newTenant(s);
    const b = await newTenant(s);
    for (const [t, ref] of [[a, 'a-1'], [a, 'a-2'], [b, 'b-1']] as const) {
      const r = await call(s, '/v1/payments', bearer(t.key), { method: 'POST', body: { amountMinor: 1000, currency: 'GBP', reference: ref } });
      expect(r.status).toBe(201);
    }
    const listA = await call(s, '/v1/payments', bearer(a.key));
    expect(listA.json.count).toBe(2);
    expect(listA.json.payments.every((p: any) => p.tenant_id === a.tenantId)).toBe(true);
    const listB = await call(s, '/v1/payments', { ...bearer(b.key), 'x-tenant-id': a.tenantId });
    expect(listB.json.payments.map((p: any) => p.reference)).toEqual(['b-1']);
  });

  it('RLS rejects writing a row for another tenant even if the body asks for it', async () => {
    const a = await newTenant(s);
    const b = await newTenant(s);
    const r = await call(s, '/v1/payments', bearer(a.key), { method: 'POST', body: { amountMinor: 5, currency: 'GBP', reference: 'x', tenantId: b.tenantId } });
    expect(r.status).toBe(403);
  });

  it('the RLS role sees nothing when no tenant is set', async () => {
    const c = new pg.Client({ connectionString: sampleAppUrl() });
    await c.connect();
    try {
      const total = await s.pool.query('SELECT count(*)::int AS n FROM sample.payments');
      expect(total.rows[0].n).toBeGreaterThan(0);
      expect((await c.query('SELECT count(*)::int AS n FROM sample.payments')).rows[0].n).toBe(0);
    } finally {
      await c.end();
    }
  });

  it('the upstream refuses requests that did not come through the gateway', async () => {
    const a = await newTenant(s);
    const direct = await request(`${s.upstreamUrl}/payments`, { headers: { 'x-tenant-id': a.tenantId } });
    expect(direct.statusCode).toBe(401);
    await direct.body.dump();
    const forged = await request(`${s.upstreamUrl}/payments`, { headers: { 'x-tenant-id': a.tenantId, 'x-gateway-signature': signTenant('wrong-secret', a.tenantId, 'GET', '/payments') } });
    expect(forged.statusCode).toBe(401);
    await forged.body.dump();
    // A signature for tenant A cannot be replayed with tenant B's id.
    const b = await newTenant(s);
    const swapped = await request(`${s.upstreamUrl}/payments`, { headers: { 'x-tenant-id': b.tenantId, 'x-gateway-signature': signTenant(s.config.upstreamSigningSecret, a.tenantId, 'GET', '/payments') } });
    expect(swapped.statusCode).toBe(401);
    await swapped.body.dump();
  });

  it('routes a tenant to its own upstream when it has a tenant-specific route', async () => {
    const dedicated = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ cell: 'dedicated', tenant: req.headers['x-tenant-id'] }));
    });
    await new Promise<void>((r) => dedicated.listen(0, '127.0.0.1', r));
    try {
      const vip = await newTenant(s);
      const other = await newTenant(s);
      const created = await admin(s, 'POST', '/routes', { name: 'echo', tenantId: vip.tenantId, pathPrefix: '/v1/echo', upstreamUrl: `http://127.0.0.1:${(dedicated.address() as AddressInfo).port}/echo`, stripPrefix: true });
      expect(created.status).toBe(201);
      expect((await call(s, '/v1/echo', bearer(vip.key))).json).toEqual({ cell: 'dedicated', tenant: vip.tenantId });
      expect((await call(s, '/v1/echo', bearer(other.key))).json.cell).toBeUndefined();
      await admin(s, 'DELETE', `/routes/${created.body.id}`);
    } finally {
      dedicated.close();
    }
  });

  it('rejects dot-segment paths that would escape the route', async () => {
    const a = await newTenant(s);
    // node:http sends the path verbatim (fetch/undici would normalise it client-side first).
    const raw = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const u = new URL(s.url);
        httpRequest({ host: u.hostname, port: u.port, path, headers: bearer(a.key) }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on('error', reject).end();
      });
    expect(await raw('/v1/echo/../payments')).toBe(400);
    expect(await raw('/v1/echo/%2e%2e/payments')).toBe(400);
    expect(await raw('/v1/echo/.%2E/payments')).toBe(400);
  });
});

describe('OAuth2 / JWT', () => {
  it('platform issuer: the tenant claim selects the tenant; audience and expiry are enforced', async () => {
    const a = await newTenant(s);
    const iss = `https://idp.platform.test/${a.slug}`;
    expect((await admin(s, 'POST', '/issuers', { issuer: iss, jwksUri: jwksUrl, audience: 'tenant-gateway', tenantClaim: 'tenant' })).status).toBe(201);

    const ok = await call(s, '/v1/echo', bearer(await mint({ tenant: a.slug }, { iss, aud: 'tenant-gateway' })));
    expect(ok.status).toBe(200);
    expect(ok.json.tenant).toBe(a.tenantId);

    expect((await call(s, '/v1/echo', bearer(await mint({ tenant: a.slug }, { iss, aud: 'someone-else' })))).status).toBe(401);
    expect((await call(s, '/v1/echo', bearer(await mint({ tenant: a.slug }, { iss, aud: 'tenant-gateway', exp: '-10m' })))).status).toBe(401);
    expect((await call(s, '/v1/echo', bearer(await mint({}, { iss, aud: 'tenant-gateway' })))).status).toBe(401);
    expect((await call(s, '/v1/echo', bearer(await mint({ tenant: a.slug }, { iss: 'https://evil.test', aud: 'tenant-gateway' })))).json.title).toBe('unknown_issuer');
  });

  it('tenant-owned issuer cannot mint tokens for another tenant', async () => {
    const a = await newTenant(s);
    const b = await newTenant(s);
    const iss = `https://login.${a.slug}.test`;
    await admin(s, 'POST', '/issuers', { issuer: iss, jwksUri: jwksUrl, audience: 'tenant-gateway', tenantId: a.tenantId, tenantClaim: 'org' });
    const own = await call(s, '/v1/echo', bearer(await mint({}, { iss, aud: 'tenant-gateway' })));
    expect(own.json.tenant).toBe(a.tenantId);
    const cross = await call(s, '/v1/echo', bearer(await mint({ org: b.slug }, { iss, aud: 'tenant-gateway' })));
    expect(cross.status).toBe(403);
    expect(cross.json.title).toBe('tenant_mismatch');
  });

  it('rejects a token signed with a key that is not in the JWKS', async () => {
    const a = await newTenant(s);
    const iss = `https://idp2.platform.test/${a.slug}`;
    await admin(s, 'POST', '/issuers', { issuer: iss, jwksUri: jwksUrl, audience: 'tenant-gateway' });
    const rogue = await generateKeyPair('RS256');
    const token = await new SignJWT({ tenant: a.slug }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(iss).setAudience('tenant-gateway').setExpirationTime('5m').sign(rogue.privateKey);
    expect((await call(s, '/v1/echo', bearer(token))).status).toBe(401);
  });
});
