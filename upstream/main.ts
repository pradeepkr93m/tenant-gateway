import { buildUpstream } from './app.js';

const { app } = buildUpstream({
  databaseUrl: process.env.UPSTREAM_DATABASE_URL ?? 'postgres://sample_app:sample_app@localhost:5432/gateway',
  signingSecret: process.env.UPSTREAM_SIGNING_SECRET ?? 'dev-only-upstream-secret',
  logLevel: process.env.LOG_LEVEL ?? 'info',
});
await app.listen({ port: Number(process.env.PORT ?? 9000), host: process.env.HOST ?? '0.0.0.0' });
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void app.close().then(() => process.exit(0)));
