/**
 * Gateway overhead benchmark.
 *
 * Sends the same request (GET /echo, no database work) at the same concurrency
 *   A) straight to the sample upstream, and
 *   B) through the gateway (API-key auth from cache, one Redis EVALSHA for the limiter,
 *      header injection + HMAC signing, proxy, async metering),
 * records every request's latency on the client and reports p50/p95/p99 for both.
 * Overhead = B - A at each percentile. Writes results/overhead.json and prints a markdown table.
 *
 * Env: GATEWAY_URL, UPSTREAM_URL, ADMIN_TOKEN, DURATION_S (default 20), WARMUP_S (5), CONCURRENCY (16),
 *      RATE (req/s; 0 = closed loop at saturation, the default). With RATE set, workers are paced so
 *      the total offered load is fixed; latency is then mostly service time, not queueing.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { Pool, request } from 'undici';

const GATEWAY = process.env.GATEWAY_URL ?? 'http://127.0.0.1:8080';
const UPSTREAM = process.env.UPSTREAM_URL ?? 'http://127.0.0.1:9000';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? 'dev-admin-token';
const DURATION_S = Number(process.env.DURATION_S ?? 20);
const WARMUP_S = Number(process.env.WARMUP_S ?? 5);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 16);
const RATE = Number(process.env.RATE ?? 0);
const MODE = RATE > 0 ? `rate-${RATE}` : 'saturation';

async function adminCall(method: string, path: string, body?: unknown) {
  const res = await request(`${GATEWAY}/admin${path}`, {
    method: method as 'GET',
    headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.body.json()) as any;
  if (res.statusCode >= 300 && res.statusCode !== 409) throw new Error(`${method} ${path}: ${res.statusCode} ${JSON.stringify(json)}`);
  return json;
}

/** A tenant whose limits never trigger, so every call runs the full limiter script and is forwarded. */
async function benchKey(): Promise<string> {
  await adminCall('PUT', '/plans/bench', { name: 'Bench (unlimited)', burst: 1e8, refillPerSec: 1e8, sustainedPerMin: 1e9, monthlyQuota: 1e15 });
  const tenants = (await adminCall('GET', '/tenants')) as any[];
  let t = tenants.find((x) => x.slug === 'bench');
  if (!t) t = await adminCall('POST', '/tenants', { slug: 'bench', name: 'Benchmark', planId: 'bench', enforcement: 'enforce' });
  const k = await adminCall('POST', `/tenants/${t.id}/keys`, { label: 'bench' });
  return k.key;
}

function pct(sorted: number[], p: number): number {
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, i)]!;
}

async function run(origin: string, path: string, headers: Record<string, string>, seconds: number) {
  const pool = new Pool(origin, { connections: CONCURRENCY, pipelining: 1 });
  const lat: number[] = [];
  let non2xx = 0;
  const end = performance.now() + seconds * 1000;
  const interval = RATE > 0 ? (CONCURRENCY / RATE) * 1000 : 0;
  const worker = async (w: number) => {
    let next = performance.now() + (interval * w) / CONCURRENCY;
    while (performance.now() < end) {
      if (interval) {
        const wait = next - performance.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        next += interval;
      }
      const t0 = performance.now();
      const res = await pool.request({ path, method: 'GET', headers });
      await res.body.dump();
      lat.push(performance.now() - t0);
      if (res.statusCode !== 200) non2xx++;
    }
  };
  const started = performance.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, (_, w) => worker(w)));
  const elapsed = (performance.now() - started) / 1000;
  await pool.close();
  lat.sort((a, b) => a - b);
  return {
    requests: lat.length,
    non2xx,
    rps: Math.round(lat.length / elapsed),
    p50: +pct(lat, 50).toFixed(3),
    p95: +pct(lat, 95).toFixed(3),
    p99: +pct(lat, 99).toFixed(3),
  };
}

const key = await benchKey();
const auth = { authorization: `Bearer ${key}` };
const gw = new URL(GATEWAY);
const up = new URL(UPSTREAM);

console.error(`warm-up ${WARMUP_S}s each…`);
await run(up.origin, '/echo', {}, WARMUP_S);
await run(gw.origin, '/v1/echo', auth, WARMUP_S);

console.error(`measuring ${DURATION_S}s each at concurrency ${CONCURRENCY}…`);
const direct = await run(up.origin, '/echo', {}, DURATION_S);
const viaGateway = await run(gw.origin, '/v1/echo', auth, DURATION_S);

const overhead = {
  p50: +(viaGateway.p50 - direct.p50).toFixed(3),
  p95: +(viaGateway.p95 - direct.p95).toFixed(3),
  p99: +(viaGateway.p99 - direct.p99).toFixed(3),
};
const result = {
  mode: MODE,
  offeredRate: RATE || null,
  measuredAt: new Date().toISOString(),
  machine: `${os.cpus()[0]?.model ?? 'unknown'} x${os.cpus().length}, ${Math.round(os.totalmem() / 2 ** 30)} GiB, ${os.platform()} ${os.release()}, node ${process.version}`,
  concurrency: CONCURRENCY,
  durationSeconds: DURATION_S,
  direct,
  viaGateway,
  overheadMs: overhead,
};
await mkdir('results', { recursive: true });
await writeFile(`results/overhead-${MODE}.json`, JSON.stringify(result, null, 2) + '\n');

const row = (name: string, r: typeof direct) => `| ${name} | ${r.requests} | ${r.rps} | ${r.p50.toFixed(2)} | ${r.p95.toFixed(2)} | ${r.p99.toFixed(2)} | ${r.non2xx} |`;
console.log(`Measured ${result.measuredAt} on ${result.machine}; ${RATE ? `${RATE} req/s offered` : 'closed loop (saturation)'}, ${CONCURRENCY} connections, ${DURATION_S}s per run.\n`);
console.log('| Target | Requests | Req/s | p50 ms | p95 ms | p99 ms | non-200 |');
console.log('|---|---:|---:|---:|---:|---:|---:|');
console.log(row('Upstream direct', direct));
console.log(row('Through gateway', viaGateway));
console.log(`| **Gateway overhead** | | | **${overhead.p50.toFixed(2)}** | **${overhead.p95.toFixed(2)}** | **${overhead.p99.toFixed(2)}** | |`);
