import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { admin, bearer, call, ensureRoutes, newTenant, sleep, startStack, type Stack } from './stack.js';
import { looksLikeIssuedKey } from '../src/auth/apiKeys.js';

let s: Stack;
let replica: Stack; // a second gateway on the same Redis/Postgres

beforeAll(async () => {
  s = await startStack();
  replica = await startStack({ upstreamUrl: s.upstreamUrl });
  await ensureRoutes(s);
  await replica.gw.reload();
});
afterAll(async () => {
  await replica.close();
  await s.close();
});

describe('API keys', () => {
  it('issues prefix-identifiable keys and stores only a keyed hash', async () => {
    const t = await newTenant(s);
    expect(looksLikeIssuedKey(t.key)).toBe(true);
    const { rows } = await s.pool.query('SELECT prefix, key_hash, label FROM gateway.api_keys WHERE id = $1', [t.keyId]);
    expect(t.key.startsWith(rows[0].prefix + '_')).toBe(true);
    expect(rows[0].key_hash).toHaveLength(32);
    const dump = JSON.stringify((await s.pool.query('SELECT * FROM gateway.api_keys')).rows);
    expect(dump).not.toContain(t.key.split('_').pop());
    const list = await admin(s, 'GET', `/tenants/${t.tenantId}/keys`);
    expect(JSON.stringify(list.body)).not.toContain(t.key);
  });

  it('accepts the key as Bearer or X-API-Key and rejects unknown keys', async () => {
    const t = await newTenant(s);
    expect((await call(s, '/v1/echo', bearer(t.key))).status).toBe(200);
    expect((await call(s, '/v1/echo', { 'x-api-key': t.key })).status).toBe(200);
    const bad = await call(s, '/v1/echo', bearer(t.key.slice(0, -1) + (t.key.endsWith('A') ? 'B' : 'A')));
    expect(bad.status).toBe(401);
    expect(bad.json.title).toBe('invalid_key');
    expect((await call(s, '/v1/echo')).status).toBe(401);
  });

  it('rotation: old and new keys both work during the grace period, then only the new one', async () => {
    const t = await newTenant(s);
    // Warm both replicas' caches with the old key before rotating.
    expect((await call(s, '/v1/echo', bearer(t.key))).status).toBe(200);
    expect((await call(replica, '/v1/echo', bearer(t.key))).status).toBe(200);

    const rot = await admin(s, 'POST', `/keys/${t.keyId}/rotate`, { graceSeconds: 2 });
    expect(rot.status).toBe(201);
    const newKey = rot.body.key as string;
    expect(newKey).not.toBe(t.key);

    for (const gw of [s, replica]) {
      expect((await call(gw, '/v1/echo', bearer(t.key))).status).toBe(200);
      expect((await call(gw, '/v1/echo', bearer(newKey))).status).toBe(200);
    }
    const keys = await admin(s, 'GET', `/tenants/${t.tenantId}/keys`);
    expect(keys.body.find((k: any) => k.id === t.keyId).state).toBe('rotating');

    await sleep(2200);
    for (const gw of [s, replica]) {
      const old = await call(gw, '/v1/echo', bearer(t.key));
      expect(old.status).toBe(401);
      expect(old.json.title).toBe('key_expired');
      expect((await call(gw, '/v1/echo', bearer(newKey))).status).toBe(200);
    }
  });

  it('rotating twice never extends the old key', async () => {
    const t = await newTenant(s);
    await admin(s, 'POST', `/keys/${t.keyId}/rotate`, { graceSeconds: 60 });
    const again = await admin(s, 'POST', `/keys/${t.keyId}/rotate`, { graceSeconds: 3600 });
    expect(again.status).toBe(201);
    const { rows } = await s.pool.query('SELECT expires_at - now() AS left FROM gateway.api_keys WHERE id = $1', [t.keyId]);
    expect(rows[0].left.minutes ?? 0).toBeLessThanOrEqual(1);
  });

  it('revocation takes effect on every replica without waiting for the cache TTL', async () => {
    const t = await newTenant(s);
    expect((await call(replica, '/v1/echo', bearer(t.key))).status).toBe(200); // cached on the replica
    await admin(s, 'POST', `/keys/${t.keyId}/revoke`);
    await sleep(100); // pub/sub hop
    const r = await call(replica, '/v1/echo', bearer(t.key));
    expect(r.status).toBe(401);
    expect(r.json.title).toBe('key_revoked');
  });

  it('suspending a tenant blocks its keys', async () => {
    const t = await newTenant(s);
    expect((await call(s, '/v1/echo', bearer(t.key))).status).toBe(200);
    await admin(s, 'PATCH', `/tenants/${t.tenantId}`, { status: 'suspended' });
    expect((await call(s, '/v1/echo', bearer(t.key))).status).toBe(403);
  });

  it('imported legacy keys work unchanged, including in the legacy header', async () => {
    const legacyStack = await startStack({ upstreamUrl: s.upstreamUrl, config: { legacyKeyHeader: 'X-Merchant-Key' } });
    try {
      const t = await newTenant(s);
      const legacy = 'mk_live_0123456789abcdefghijklmnop';
      const imp = await admin(s, 'POST', `/tenants/${t.tenantId}/keys/import`, { key: legacy, label: 'old platform' });
      expect(imp.status).toBe(201);
      expect(imp.body.prefix).not.toContain(legacy.slice(6));
      const r = await call(legacyStack, '/v1/echo', { 'x-merchant-key': legacy });
      expect(r.status).toBe(200);
      expect(r.json.tenant).toBe(t.tenantId);
      expect((await admin(s, 'POST', `/tenants/${t.tenantId}/keys/import`, { key: 'short' })).status).toBe(400);
    } finally {
      await legacyStack.close();
    }
  });
});
