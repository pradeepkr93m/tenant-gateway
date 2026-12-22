export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5441/tgw_test';
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6391/15';

/** The sample upstream connects as the RLS-bound role, never as the owner. */
export function sampleAppUrl(): string {
  const u = new URL(TEST_DATABASE_URL);
  u.username = 'sample_app';
  u.password = 'sample_app';
  return u.toString();
}
