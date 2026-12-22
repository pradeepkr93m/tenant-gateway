import type pg from 'pg';

export const METER_EVENT_NAME = 'api_units';

export interface ExportOptions {
  /** 'YYYY-MM' (UTC). */
  month: string;
  granularity: 'hour' | 'month';
  /** Exclude the hour still being written (and a settle margin for the meter flush). Default true. */
  closedOnly?: boolean;
  now?: Date;
  settleMs?: number;
}

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function monthRange(month: string): { start: Date; end: Date } {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) throw new Error('month must be YYYY-MM');
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) throw new Error('month must be YYYY-MM');
  return { start: new Date(Date.UTC(y, mo - 1, 1)), end: new Date(Date.UTC(y, mo, 1)) };
}

/**
 * Usage CSV shaped for a usage-based billing import. Each row maps onto one Stripe Billing
 * meter event (event_name, payload.stripe_customer_id, payload.value, identifier, timestamp);
 * `identifier` is deterministic, so re-importing the same file is idempotent on the billing side.
 * Nothing here calls Stripe.
 */
export async function usageCsv(pool: pg.Pool, opts: ExportOptions): Promise<string> {
  const { start, end } = monthRange(opts.month);
  const now = opts.now ?? new Date();
  const closedOnly = opts.closedOnly ?? true;
  const settle = opts.settleMs ?? 10_000;
  // Only hours that ended (plus the flush settle margin) are final; an open hour would be
  // exported with a partial value under an identifier the billing system then deduplicates.
  const cutoff = new Date(now.getTime() - settle);
  cutoff.setUTCMinutes(0, 0, 0); // start of the newest hour that may still change
  const upper = closedOnly ? new Date(Math.min(end.getTime(), cutoff.getTime())) : end;

  const bucket = opts.granularity === 'hour' ? "u.hour" : "date_trunc('month', u.hour AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'";
  const { rows } = await pool.query(
    `SELECT t.id AS tenant_id, t.slug, t.stripe_customer_id, p.stripe_price_id, ${bucket} AS period_start,
            SUM(u.units)::bigint AS units, SUM(u.billable)::bigint AS calls, SUM(u.limited)::bigint AS limited
       FROM gateway.usage_hourly u
       JOIN gateway.tenants t ON t.id = u.tenant_id
       JOIN gateway.plans p ON p.id = t.plan_id
      WHERE u.hour >= $1 AND u.hour < $2
      GROUP BY 1, 2, 3, 4, 5
     HAVING SUM(u.units) > 0
      ORDER BY 2, 5`,
    [start, upper],
  );

  const header = ['event_name', 'tenant_id', 'tenant_slug', 'stripe_customer_id', 'stripe_price_id', 'period_start', 'period_end', 'value', 'billable_calls', 'limited_calls', 'final', 'identifier'];
  const lines = [header.join(',')];
  for (const r of rows) {
    const ps = new Date(r.period_start);
    const pe = opts.granularity === 'hour' ? new Date(ps.getTime() + 3600_000) : monthRange(opts.month).end;
    const id = `tgw:${r.slug}:${opts.granularity}:${ps.toISOString()}`;
    // A month (or hour) is final once it has fully ended; import non-final rows only as previews.
    const final = pe.getTime() <= cutoff.getTime();
    lines.push(
      [METER_EVENT_NAME, r.tenant_id, r.slug, r.stripe_customer_id, r.stripe_price_id, ps, pe, r.units, r.calls, r.limited, final, id].map(csvCell).join(','),
    );
  }
  return lines.join('\n') + '\n';
}
