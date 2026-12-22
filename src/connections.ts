import pg from 'pg';
import { Redis } from 'ioredis';
import type { Config } from './config.js';

export function connect(config: Config) {
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
  // Short command timeout: the limiter must answer fast or fall back to LIMITER_FAIL_MODE.
  const redis = new Redis(config.redisUrl, { commandTimeout: config.limiterTimeoutMs, maxRetriesPerRequest: 1, enableAutoPipelining: true });
  const subscriber = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  return { pool, redis, subscriber };
}
