import { randomUUID } from 'node:crypto';
import type pg from 'pg';


export interface UsageEvent {
  tenantId: string;
  route: string;
  /** Billable units if the call is billable (route cost). */
  cost: number;
  /** Upstream answered < 500 (billable), or one of the non-billable outcomes. */
  billable: boolean;
  limited: boolean;
  shadowLimited: boolean;
  error: boolean;
  at?: Date;
}

interface Bucket {
  tenantId: string;
  route: string;
  hour: string;
  requests: number;
  billable: number;
  units: number;
  limited: number;
  shadowLimited: number;
  errors: number;
}

export function hourOf(d: Date): string {
  const h = new Date(d);
  h.setUTCMinutes(0, 0, 0);
  return h.toISOString();
}

/**
 * Counts usage in memory and flushes aggregated rows to Postgres on a timer.
 * record() is a Map update: no I/O on the request path.
 *
 * Each flush is one transaction that also inserts its batch id into gateway.meter_batches, so a
 * flush that timed out but actually committed is not double-counted when retried. A crash loses
 * at most one flush interval of counts; README "Trade-offs" covers the alternative (Redis Streams).
 */
export class UsageMeter {
  private buf = new Map<string, Bucket>();
  private pending: { id: string; rows: Bucket[] }[] = [];
  private seq = 0;
  private timer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> | null = null;
  private readonly instance = randomUUID().slice(0, 8);

  constructor(
    private readonly pool: pg.Pool,
    private readonly flushMs: number,
    private readonly onError: (err: unknown) => void = () => undefined,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.flush().catch(this.onError), this.flushMs);
    this.timer.unref();
  }

  /** Per-tenant requests per second over the last 60 s (ring buffer, this replica only). */
  private recent = new Map<string, { counts: number[]; secs: number[] }>();

  recentRates(nowMs = Date.now()): Record<string, number[]> {
    const nowSec = Math.floor(nowMs / 1000);
    const out: Record<string, number[]> = {};
    for (const [tenant, r] of this.recent) {
      const series: number[] = [];
      for (let s = nowSec - 59; s <= nowSec; s++) {
        const i = s % 60;
        series.push(r.secs[i] === s ? r.counts[i]! : 0);
      }
      if (series.some((n) => n > 0)) out[tenant] = series;
      else this.recent.delete(tenant);
    }
    return out;
  }

  record(e: UsageEvent): void {
    const at = e.at ?? new Date();
    const sec = Math.floor(at.getTime() / 1000);
    let r = this.recent.get(e.tenantId);
    if (!r) {
      r = { counts: new Array(60).fill(0), secs: new Array(60).fill(-1) };
      this.recent.set(e.tenantId, r);
    }
    const i = sec % 60;
    if (r.secs[i] !== sec) {
      r.secs[i] = sec;
      r.counts[i] = 0;
    }
    r.counts[i]!++;

    const hour = hourOf(at);
    const k = `${e.tenantId}|${e.route}|${hour}`;
    let b = this.buf.get(k);
    if (!b) {
      b = { tenantId: e.tenantId, route: e.route, hour, requests: 0, billable: 0, units: 0, limited: 0, shadowLimited: 0, errors: 0 };
      this.buf.set(k, b);
    }
    b.requests++;
    if (e.billable) {
      b.billable++;
      b.units += e.cost;
    }
    if (e.limited) b.limited++;
    if (e.shadowLimited) b.shadowLimited++;
    if (e.error) b.errors++;
  }

  /** Unflushed counts, for "live" views. */
  snapshot(): Bucket[] {
    return [...this.buf.values(), ...this.pending.flatMap((p) => p.rows)].map((b) => ({ ...b }));
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.doFlush().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async doFlush(): Promise<void> {
    if (this.buf.size) {
      this.pending.push({ id: `${this.instance}-${++this.seq}`, rows: [...this.buf.values()] });
      this.buf = new Map();
    }
    while (this.pending.length) {
      const batch = this.pending[0]!;
      await this.writeBatch(batch.id, batch.rows);
      this.pending.shift();
    }
  }

  /** Exposed for tests that simulate a retried flush. */
  async writeBatch(batchId: string, rows: Bucket[]): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const claimed = await client.query('INSERT INTO gateway.meter_batches (batch_id) VALUES ($1) ON CONFLICT DO NOTHING', [batchId]);
      if (claimed.rowCount === 0) {
        await client.query('ROLLBACK');
        return false; // already applied
      }
      await client.query(
        `INSERT INTO gateway.usage_hourly (tenant_id, route, hour, requests, billable, units, limited, shadow_limited, errors)
         SELECT * FROM unnest($1::uuid[], $2::text[], $3::timestamptz[], $4::bigint[], $5::bigint[], $6::bigint[], $7::bigint[], $8::bigint[], $9::bigint[])
         ON CONFLICT (tenant_id, route, hour) DO UPDATE SET
           requests = usage_hourly.requests + EXCLUDED.requests,
           billable = usage_hourly.billable + EXCLUDED.billable,
           units = usage_hourly.units + EXCLUDED.units,
           limited = usage_hourly.limited + EXCLUDED.limited,
           shadow_limited = usage_hourly.shadow_limited + EXCLUDED.shadow_limited,
           errors = usage_hourly.errors + EXCLUDED.errors`,
        [
          rows.map((r) => r.tenantId),
          rows.map((r) => r.route),
          rows.map((r) => r.hour),
          rows.map((r) => r.requests),
          rows.map((r) => r.billable),
          rows.map((r) => r.units),
          rows.map((r) => r.limited),
          rows.map((r) => r.shadowLimited),
          rows.map((r) => r.errors),
        ],
      );
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.flush();
  }
}
