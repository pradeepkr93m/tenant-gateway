function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got ${raw}`);
  return n;
}

function str(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`${name} is required`);
  return v;
}

export interface Config {
  port: number;
  host: string;
  databaseUrl: string;
  redisUrl: string;
  /** Server-side secret mixed into API-key hashes; a DB dump alone cannot be brute-forced offline. */
  keyPepper: string;
  /** Shared with upstreams so they can check the injected tenant header came from the gateway. */
  upstreamSigningSecret: string;
  adminToken: string;
  meterFlushMs: number;
  principalCacheMs: number;
  limiterTimeoutMs: number;
  /** What to do when Redis is unreachable: 'open' forwards (availability), 'closed' answers 503. */
  limiterFailMode: 'open' | 'closed';
  upstreamTimeoutMs: number;
  adminUiDir: string | undefined;
  /** Optional header an existing integration already sends its key in (e.g. x-merchant-key). */
  legacyKeyHeader: string | undefined;
  logLevel: string;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const failMode = str('LIMITER_FAIL_MODE', 'open');
  if (failMode !== 'open' && failMode !== 'closed') throw new Error('LIMITER_FAIL_MODE must be open|closed');
  return {
    port: num('PORT', 8080),
    host: str('HOST', '0.0.0.0'),
    databaseUrl: str('DATABASE_URL', 'postgres://gateway:gateway@localhost:5432/gateway'),
    redisUrl: str('REDIS_URL', 'redis://localhost:6379'),
    keyPepper: str('KEY_PEPPER', 'dev-only-pepper-change-me'),
    upstreamSigningSecret: str('UPSTREAM_SIGNING_SECRET', 'dev-only-upstream-secret'),
    adminToken: str('ADMIN_TOKEN', 'dev-admin-token'),
    meterFlushMs: num('METER_FLUSH_MS', 1000),
    principalCacheMs: num('PRINCIPAL_CACHE_MS', 30_000),
    limiterTimeoutMs: num('LIMITER_TIMEOUT_MS', 50),
    limiterFailMode: failMode,
    upstreamTimeoutMs: num('UPSTREAM_TIMEOUT_MS', 10_000),
    adminUiDir: process.env.ADMIN_UI_DIR,
    legacyKeyHeader: process.env.LEGACY_KEY_HEADER || undefined,
    logLevel: str('LOG_LEVEL', 'info'),
    ...overrides,
  };
}
