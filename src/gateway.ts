import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { Redis } from 'ioredis';
import { Agent, request as undiciRequest } from 'undici';
import type { Config } from './config.js';
import { Store, type Route, type Tenant } from './store.js';
import { AuthError, PrincipalResolver, extractCredential, type Principal } from './auth/resolver.js';
import { RateLimiter, rateLimitHeaders, type LimitDecision, type LimitPolicy } from './limiter/limiter.js';
import { RouteTable } from './proxy/router.js';
import { signTenant } from './proxy/signing.js';
import { UsageMeter } from './metering/meter.js';
import { registerAdmin } from './admin/routes.js';

export const INVALIDATE_CHANNEL = 'tgw:invalidate';

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host',
]);

export interface GatewayDeps {
  config: Config;
  pool: pg.Pool;
  /** Commands (limiter, publish). Should be created with commandTimeout = config.limiterTimeoutMs. */
  redis: Redis;
  /** Dedicated subscriber connection for cache invalidation. Optional in tests. */
  subscriber?: Redis;
  now?: () => number;
}

export interface Gateway {
  app: FastifyInstance;
  meter: UsageMeter;
  resolver: PrincipalResolver;
  routes: RouteTable;
  store: Store;
  /** Reload routes and issuers from Postgres (also triggered by pub/sub). */
  reload(): Promise<void>;
  publish(msg: string): Promise<void>;
  close(): Promise<void>;
}

export function policyFor(tenant: Tenant, route: Route): LimitPolicy {
  return {
    burst: route.burstOverride ?? tenant.plan.burst,
    refillPerSec: tenant.plan.refillPerSec,
    sustainedPerWindow: route.sustainedOverride ?? tenant.plan.sustainedPerMin,
    windowMs: 60_000,
    monthlyQuota: tenant.plan.monthlyQuota,
  };
}

function problem(reply: FastifyReply, status: number, code: string, detail: string, headers: Record<string, string> = {}) {
  return reply
    .code(status)
    .headers(headers)
    .type('application/problem+json')
    .send({ type: `https://tenant-gateway.dev/errors/${code}`, title: code, status, detail, request_id: reply.request.id });
}

export async function createGateway(deps: GatewayDeps): Promise<Gateway> {
  const { config, pool, redis, subscriber } = deps;
  const store = new Store(pool);
  const resolver = new PrincipalResolver(store, { pepper: config.keyPepper, cacheMs: config.principalCacheMs, now: deps.now });
  const limiter = new RateLimiter(redis);
  const routes = new RouteTable();
  const app = Fastify({
    logger: { level: config.logLevel, redact: ['req.headers.authorization', 'req.headers["x-api-key"]'] },
    genReqId: (req) => {
      const given = req.headers['x-request-id'];
      return typeof given === 'string' && /^[\w-]{8,128}$/.test(given) ? given : randomUUID();
    },
    bodyLimit: 10 * 1024 * 1024,
  });
  const meter = new UsageMeter(pool, config.meterFlushMs, (err) => app.log.error({ err }, 'meter flush failed; will retry'));
  const dispatcher = new Agent({ connections: 128, keepAliveTimeout: 30_000, headersTimeout: config.upstreamTimeoutMs, bodyTimeout: config.upstreamTimeoutMs });
  const touchedKeys = new Set<string>();

  const reload = async () => {
    routes.load(await store.routes());
    await resolver.loadIssuers();
  };
  await reload();

  if (subscriber) {
    await subscriber.subscribe(INVALIDATE_CHANNEL);
    subscriber.on('message', (_ch: string, msg: string) => {
      if (msg === 'routes') void reload().catch((err) => app.log.error({ err }, 'route reload failed'));
      else resolver.invalidate(msg);
    });
  }
  const publish = async (msg: string) => {
    // Apply locally right away; other replicas get it over pub/sub.
    if (msg === 'routes') await reload();
    else resolver.invalidate(msg);
    await redis.publish(INVALIDATE_CHANNEL, msg).catch((err) => app.log.warn({ err }, 'invalidate publish failed'));
  };

  const touchTimer = setInterval(() => {
    if (!touchedKeys.size) return;
    const ids = [...touchedKeys];
    touchedKeys.clear();
    void store.touchKeys(ids).catch(() => undefined);
  }, 5_000);
  touchTimer.unref();

  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async (_req, reply) => {
    try {
      await Promise.all([pool.query('SELECT 1'), redis.ping()]);
      return { ok: true };
    } catch (err) {
      return reply.code(503).send({ ok: false, error: (err as Error).message });
    }
  });

  await app.register(async (admin) => registerAdmin(admin, { config, pool, store, meter, routes, publish }), { prefix: '/admin' });

  if (config.adminUiDir) {
    const fastifyStatic = (await import('@fastify/static')).default;
    await app.register(fastifyStatic, { root: config.adminUiDir, prefix: '/ui/' });
    app.get('/ui', (_req, reply) => reply.redirect('/ui/'));
  }

  // The proxy lives in its own encapsulated context so request bodies stream through untouched.
  await app.register(async (proxy) => {
    proxy.removeAllContentTypeParsers();
    proxy.addContentTypeParser('*', (_req, payload, done) => done(null, payload));

    proxy.all('/*', async (req, reply) => handle(req, reply));
  });

  async function authenticate(req: FastifyRequest): Promise<Principal> {
    const cred = extractCredential(req.headers, config.legacyKeyHeader);
    if (!cred) throw new AuthError(401, 'missing_credentials', 'send an API key (Authorization: Bearer / X-API-Key) or an OAuth2 access token');
    return cred.kind === 'jwt' ? resolver.fromJwt(cred.value) : resolver.fromApiKey(cred.value);
  }

  async function handle(req: FastifyRequest, reply: FastifyReply) {
    let principal: Principal;
    try {
      principal = await authenticate(req);
    } catch (err) {
      if (err instanceof AuthError) {
        return problem(reply, err.status, err.code, err.message, err.status === 401 ? { 'www-authenticate': 'Bearer realm="tenant-gateway"' } : {});
      }
      throw err;
    }
    const { tenant } = principal;
    if (principal.credential.type === 'api_key') touchedKeys.add(principal.credential.keyId);

    const rawUrl = req.raw.url ?? '/';
    const qIdx = rawUrl.indexOf('?');
    const path = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    const query = qIdx === -1 ? '' : rawUrl.slice(qIdx);
    // Dot segments would let '/v1/payments/../x' escape the route once URL() normalises it.
    if (/(^|\/)(\.|%2e){1,2}(\/|$)/i.test(path)) return problem(reply, 400, 'bad_path', 'dot segments are not allowed in paths');
    const route = routes.match(tenant.id, path);
    if (!route) return problem(reply, 404, 'no_route', `no route for ${path}`);

    // Never trust a client-sent tenant header. It is overwritten below; a mismatch is logged
    // because during migration it usually means a client still carries old routing logic.
    const claimed = req.headers['x-tenant-id'];
    if (claimed !== undefined && claimed !== tenant.id) {
      req.log.warn({ tenant: tenant.slug, claimed }, 'client-sent x-tenant-id ignored (does not match credential)');
    }

    const policy = policyFor(tenant, route);
    let decision: LimitDecision | null = null;
    try {
      decision = await limiter.check(tenant.id, route.name, route.cost, policy);
    } catch (err) {
      req.log.error({ err }, 'rate limiter unavailable');
      if (config.limiterFailMode === 'closed') return problem(reply, 503, 'limiter_unavailable', 'rate limiting backend unavailable', { 'retry-after': '1' });
    }

    const limitHeaders = decision ? rateLimitHeaders(policy, decision) : {};
    let shadowLimited = false;
    if (decision && !decision.allowed) {
      if (tenant.enforcement === 'enforce') {
        meter.record({ tenantId: tenant.id, route: route.name, cost: route.cost, billable: false, limited: true, shadowLimited: false, error: false });
        const detail = decision.reason === 'quota' ? 'monthly quota exhausted for your plan' : `rate limit exceeded (${decision.reason})`;
        return problem(reply, 429, decision.reason === 'quota' ? 'quota_exceeded' : 'rate_limited', detail, limitHeaders);
      }
      shadowLimited = true;
      req.log.warn({ tenant: tenant.slug, route: route.name, reason: decision.reason }, 'shadow: would have answered 429');
      limitHeaders['x-ratelimit-shadow'] = `would-limit;reason=${decision.reason}`;
      delete limitHeaders['retry-after'];
    }

    // strip_prefix: /v1/payments/123 on a route '/v1/payments' -> upstream_url + '/123'.
    const rest = route.stripPrefix ? path.slice(route.pathPrefix.replace(/\/$/, '').length) : path;
    const target = new URL(route.upstreamUrl.replace(/\/$/, '') + rest + query);
    if (!target.pathname) target.pathname = '/';

    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP_BY_HOP.has(k)) continue;
      if (k.startsWith('x-tenant-') || k.startsWith('x-gateway-')) continue; // client cannot set these
      if (k === 'x-api-key' || (config.legacyKeyHeader && k === config.legacyKeyHeader.toLowerCase())) continue;
      if (k === 'authorization') continue; // gateway credentials stop here
      headers[k] = v;
    }
    headers['x-tenant-id'] = tenant.id;
    headers['x-tenant-slug'] = tenant.slug;
    headers['x-tenant-plan'] = tenant.plan.id;
    headers['x-gateway-signature'] = signTenant(config.upstreamSigningSecret, tenant.id, req.method, target.pathname);
    headers['x-request-id'] = req.id;
    headers['x-forwarded-for'] = [req.headers['x-forwarded-for'], req.ip].filter(Boolean).join(', ');
    headers['x-forwarded-proto'] = req.protocol;
    if (req.headers.host) headers['x-forwarded-host'] = req.headers.host;

    const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== undefined;
    let upstream;
    try {
      upstream = await undiciRequest(target, {
        method: req.method as 'GET',
        headers,
        body: hasBody ? (req.body as NodeJS.ReadableStream as never) : undefined,
        dispatcher,
      });
    } catch (err) {
      req.log.error({ err, upstream: target.origin }, 'upstream request failed');
      meter.record({ tenantId: tenant.id, route: route.name, cost: route.cost, billable: false, limited: false, shadowLimited, error: true });
      return problem(reply, 502, 'upstream_unavailable', 'upstream did not respond', limitHeaders);
    }

    const status = upstream.statusCode;
    meter.record({
      tenantId: tenant.id,
      route: route.name,
      cost: route.cost,
      billable: status < 500,
      limited: false,
      shadowLimited,
      error: status >= 500,
    });

    const outHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(upstream.headers)) {
      if (v === undefined || HOP_BY_HOP.has(k)) continue;
      outHeaders[k] = v as string | string[];
    }
    reply.code(status).headers({ ...outHeaders, ...limitHeaders, 'x-request-id': req.id });
    return reply.send(upstream.body);
  }

  meter.start();

  return {
    app,
    meter,
    resolver,
    routes,
    store,
    reload,
    publish,
    async close() {
      clearInterval(touchTimer);
      await app.close();
      await meter.stop();
      await dispatcher.close();
      if (subscriber) await subscriber.unsubscribe(INVALIDATE_CHANNEL).catch(() => undefined);
    },
  };
}
