import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The gateway injects X-Tenant-Id and signs it, so an upstream that is accidentally reachable
 * without the gateway cannot be fooled by a client-supplied tenant header.
 *   X-Gateway-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "t.tenantId.METHOD.path")>
 */
export function signTenant(secret: string, tenantId: string, method: string, path: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const mac = createHmac('sha256', secret).update(`${nowSec}.${tenantId}.${method.toUpperCase()}.${path}`).digest('hex');
  return `t=${nowSec},v1=${mac}`;
}

export function verifyTenantSignature(
  secret: string,
  header: string | undefined,
  tenantId: string | undefined,
  method: string,
  path: string,
  toleranceSec = 300,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!header || !tenantId) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=', 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || Math.abs(nowSec - t) > toleranceSec || !parts.v1) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${tenantId}.${method.toUpperCase()}.${path}`).digest();
  const given = Buffer.from(parts.v1, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}
