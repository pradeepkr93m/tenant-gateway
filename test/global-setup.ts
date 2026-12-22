import pg from 'pg';
import { Redis } from 'ioredis';
import { migrate } from '../src/migrate.js';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './env.js';

export default async function setup(): Promise<void> {
  // Create the test database if the server allows it (local runs); CI provides it.
  const u = new URL(TEST_DATABASE_URL);
  const dbName = u.pathname.slice(1);
  const admin = new URL(TEST_DATABASE_URL);
  admin.pathname = '/postgres';
  const c = new pg.Client({ connectionString: admin.toString() });
  try {
    await c.connect();
    const exists = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (!exists.rowCount) await c.query(`CREATE DATABASE "${dbName}"`);
  } catch {
    /* no access to the maintenance db: assume the database exists */
  } finally {
    await c.end().catch(() => undefined);
  }

  const db = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await db.connect();
  await db.query('DROP SCHEMA IF EXISTS gateway CASCADE; DROP SCHEMA IF EXISTS sample CASCADE; DROP TABLE IF EXISTS public.schema_migrations');
  await db.end();
  await migrate(TEST_DATABASE_URL);

  const redis = new Redis(TEST_REDIS_URL);
  await redis.flushdb();
  await redis.quit();
}
