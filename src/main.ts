import { loadConfig } from './config.js';
import { connect } from './connections.js';
import { createGateway } from './gateway.js';
import { migrate } from './migrate.js';

const config = loadConfig();
const { pool, redis, subscriber } = connect(config);

if (process.env.MIGRATE_ON_START === 'true') await migrate(config.databaseUrl);

const gw = await createGateway({ config, pool, redis, subscriber });
await gw.app.listen({ port: config.port, host: config.host });

let closing = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    if (closing) return;
    closing = true;
    gw.app.log.info({ sig }, 'shutting down: draining requests and flushing the meter');
    await gw.close();
    await Promise.allSettled([pool.end(), redis.quit(), subscriber.quit()]);
    process.exit(0);
  });
}
