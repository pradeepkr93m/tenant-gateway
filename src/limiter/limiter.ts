import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Redis } from 'ioredis';

const script = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'limiter.lua'), 'utf8');

export interface LimitPolicy {
  burst: number;
  refillPerSec: number;
  sustainedPerWindow: number;
  windowMs: number;
  monthlyQuota: number;
}

export type LimitReason = 'ok' | 'burst' | 'sustained' | 'quota';
const REASONS: LimitReason[] = ['ok', 'burst', 'sustained', 'quota'];

export interface LimitDecision {
  allowed: boolean;
  reason: LimitReason;
  burstRemaining: number;
  sustainedRemaining: number;
  quotaRemaining: number;
  retryAfterMs: number;
  windowResetMs: number;
}

/** UTC calendar month, e.g. '202612', and ms until it ends. */
export function quotaPeriod(now = new Date()): { period: string; msUntilEnd: number } {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const end = Date.UTC(y, m + 1, 1);
  return { period: `${y}${String(m + 1).padStart(2, '0')}`, msUntilEnd: end - now.getTime() };
}

type WithLimit = { tgwLimit(...args: (string | number)[]): Promise<number[]> };

export class RateLimiter {
  constructor(private readonly redis: Redis) {
    if (!(redis as unknown as { tgwLimit?: unknown }).tgwLimit) {
      // defineCommand uses EVALSHA and falls back to EVAL on NOSCRIPT (e.g. after a Redis restart).
      redis.defineCommand('tgwLimit', { numberOfKeys: 3, lua: script });
    }
  }

  static keys(tenantId: string, route: string, period: string): [string, string, string] {
    const tag = `{t:${tenantId}}`;
    return [`rl:${tag}:tb:${route}`, `rl:${tag}:sw:${route}`, `rl:${tag}:q:${period}`];
  }

  async check(tenantId: string, route: string, cost: number, policy: LimitPolicy, now = new Date()): Promise<LimitDecision> {
    const { period, msUntilEnd } = quotaPeriod(now);
    const [k1, k2, k3] = RateLimiter.keys(tenantId, route, period);
    const r = await (this.redis as unknown as WithLimit).tgwLimit(
      k1, k2, k3,
      cost, policy.burst, policy.refillPerSec, policy.sustainedPerWindow, policy.windowMs, policy.monthlyQuota, msUntilEnd,
    );
    return {
      allowed: r[0] === 1,
      reason: REASONS[r[1] ?? 0] ?? 'ok',
      burstRemaining: r[2] ?? 0,
      sustainedRemaining: r[3] ?? 0,
      quotaRemaining: r[4] ?? 0,
      retryAfterMs: r[5] ?? 0,
      windowResetMs: r[6] ?? 0,
    };
  }
}

/**
 * Standard headers (IETF draft-ietf-httpapi-ratelimit-headers): the sustained window is the
 * advertised policy; Remaining is the tighter of window and burst so clients that pace by it
 * never hit a burst 429.
 */
export function rateLimitHeaders(policy: LimitPolicy, d: LimitDecision): Record<string, string> {
  const windowSec = Math.round(policy.windowMs / 1000);
  const remaining = Math.max(0, Math.min(d.sustainedRemaining, d.burstRemaining));
  const h: Record<string, string> = {
    'ratelimit-limit': String(policy.sustainedPerWindow),
    'ratelimit-remaining': String(remaining),
    'ratelimit-reset': String(Math.max(1, Math.ceil(d.windowResetMs / 1000))),
    'ratelimit-policy': `${policy.sustainedPerWindow};w=${windowSec};burst=${policy.burst}`,
    'x-quota-limit': String(policy.monthlyQuota),
    'x-quota-remaining': String(d.quotaRemaining),
  };
  if (!d.allowed) h['retry-after'] = String(Math.max(1, Math.ceil(d.retryAfterMs / 1000)));
  return h;
}
