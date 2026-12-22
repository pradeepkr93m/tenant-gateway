import { createHmac, randomBytes } from 'node:crypto';

/**
 * Key format: tgw_live_<8 hex>_<43 base64url chars (32 random bytes)>
 *   - the `tgw_live_` prefix lets secret scanners (e.g. GitHub push protection) recognise leaks;
 *   - `tgw_live_<8 hex>` is the public, display-safe prefix shown in the admin UI and logs;
 *   - only HMAC-SHA256(pepper, key) is stored. Keys carry 256 bits of entropy, so a fast keyed
 *     hash is enough (bcrypt/argon2 protect low-entropy passwords and would add ms to every call).
 */
export const KEY_PREFIX = 'tgw_live_';
const KEY_RE = /^tgw_live_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/;

export interface GeneratedKey {
  plaintext: string;
  prefix: string;
}

export function generateKey(): GeneratedKey {
  const id = randomBytes(4).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  return { plaintext: `${KEY_PREFIX}${id}_${secret}`, prefix: `${KEY_PREFIX}${id}` };
}

export function hashKey(pepper: string, key: string): Buffer {
  return createHmac('sha256', pepper).update(key, 'utf8').digest();
}

export function looksLikeIssuedKey(key: string): boolean {
  return KEY_RE.test(key);
}

/** Display prefix for an imported legacy key: never reveal more than a few characters. */
export function legacyPrefix(key: string): string {
  return `legacy_${key.slice(0, 4)}…`;
}
