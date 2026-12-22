import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, getToken, setToken, type ApiKey, type Live, type Plan, type Readiness, type Tenant } from './api';

type Tab = 'tenants' | 'plans' | 'usage';

const fmt = new Intl.NumberFormat('en-GB');
const ago = (iso: string | null) => {
  if (!iso) return '—';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 0) return `in ${fmtDuration(-s)}`;
  return `${fmtDuration(s)} ago`;
};
const fmtDuration = (s: number) => (s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`);

export function App() {
  const [token, setTok] = useState(getToken());
  const [authed, setAuthed] = useState(false);
  const [tab, setTab] = useState<Tab>('tenants');
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [t, p] = await Promise.all([api<Tenant[]>('GET', '/tenants'), api<Plan[]>('GET', '/plans')]);
      setTenants(t);
      setPlans(p);
      setAuthed(true);
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setAuthed(false);
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    if (token) void refresh();
  }, [token, refresh]);

  if (!authed) {
    return (
      <main className="login">
        <h1>tenant-gateway</h1>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const v = (new FormData(e.currentTarget).get('token') as string).trim();
            setToken(v);
            setTok(v);
            void refresh();
          }}
        >
          <label>
            Admin token
            <input name="token" type="password" autoComplete="off" defaultValue={token} autoFocus />
          </label>
          <button type="submit">Sign in</button>
          {error && token && <p className="error">{error}</p>}
        </form>
      </main>
    );
  }

  return (
    <div className="shell">
      <header>
        <h1>tenant-gateway</h1>
        <nav>
          {(['tenants', 'plans', 'usage'] as Tab[]).map((t) => (
            <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
              {t === 'usage' ? 'Live usage' : t[0]!.toUpperCase() + t.slice(1)}
            </button>
          ))}
        </nav>
      </header>
      {error && <p className="error banner">{error}</p>}
      {tab === 'tenants' && <Tenants tenants={tenants} plans={plans} onChange={refresh} onError={setError} />}
      {tab === 'plans' && <Plans plans={plans} />}
      {tab === 'usage' && <Usage tenants={tenants} />}
    </div>
  );
}

function Tenants({ tenants, plans, onChange, onError }: { tenants: Tenant[]; plans: Plan[]; onChange: () => Promise<void>; onError: (e: string) => void }) {
  const [selected, setSelected] = useState<string | null>(null);
  const sel = tenants.find((t) => t.id === selected) ?? null;
  const patch = async (id: string, body: Partial<Pick<Tenant, 'enforcement'>> & { planId?: string }) => {
    try {
      await api('PATCH', `/tenants/${id}`, body);
      await onChange();
    } catch (e) {
      onError((e as Error).message);
    }
  };
  return (
    <section className="split">
      <div>
        <table>
          <thead>
            <tr>
              <th>Tenant</th>
              <th>Plan</th>
              <th>Enforcement</th>
              <th>Keys</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {tenants.map((t) => (
              <tr key={t.id} className={t.id === selected ? 'selected' : ''} onClick={() => setSelected(t.id)}>
                <td>
                  <strong>{t.name}</strong>
                  <div className="muted mono">{t.slug}</div>
                </td>
                <td onClick={(e) => e.stopPropagation()}>
                  <select value={t.plan.id} onChange={(e) => void patch(t.id, { planId: e.target.value })}>
                    {plans.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </td>
                <td onClick={(e) => e.stopPropagation()}>
                  <div className="segmented" role="group" aria-label={`Enforcement for ${t.slug}`}>
                    {(['shadow', 'enforce'] as const).map((m) => (
                      <button key={m} className={t.enforcement === m ? `on ${m}` : ''} onClick={() => void patch(t.id, { enforcement: m })}>
                        {m}
                      </button>
                    ))}
                  </div>
                </td>
                <td className="num">{t.activeKeys}</td>
                <td>
                  <span className={`pill ${t.status}`}>{t.status}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted small">
          <b>shadow</b> evaluates every limit and logs would-be 429s but forwards the call; flip to <b>enforce</b> once readiness shows no impact.
        </p>
      </div>
      {sel ? <TenantDetail key={sel.id} tenant={sel} onChange={onChange} onError={onError} /> : <div className="empty">Select a tenant to manage its keys.</div>}
    </section>
  );
}

function TenantDetail({ tenant, onChange, onError }: { tenant: Tenant; onChange: () => Promise<void>; onError: (e: string) => void }) {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [revealed, setRevealed] = useState<{ key: string; note: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const [k, r] = await Promise.all([api<ApiKey[]>('GET', `/tenants/${tenant.id}/keys`), api<Readiness>('GET', `/tenants/${tenant.id}/readiness`)]);
      setKeys(k);
      setReadiness(r);
    } catch (e) {
      onError((e as Error).message);
    }
  }, [tenant.id, onError]);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await Promise.all([load(), onChange()]);
    } catch (e) {
      onError((e as Error).message);
    }
  };

  return (
    <aside className="detail">
      <h2>{tenant.name}</h2>
      <dl>
        <dt>Tenant id</dt>
        <dd className="mono">{tenant.id}</dd>
        <dt>Plan</dt>
        <dd>
          {tenant.plan.name}: burst {fmt.format(tenant.plan.burst)}, {fmt.format(tenant.plan.sustainedPerMin)}/min, {fmt.format(tenant.plan.monthlyQuota)} units/month
        </dd>
        <dt>Billing customer</dt>
        <dd className="mono">{tenant.stripeCustomerId ?? '—'}</dd>
      </dl>

      {readiness && (
        <div className={`readiness ${readiness.wouldLimit === 0 ? 'ok' : 'warn'}`}>
          <h3>Enforcement readiness (7 days)</h3>
          <p>
            {fmt.format(readiness.wouldLimit)} of {fmt.format(readiness.requests)} calls would have been limited ({(readiness.wouldLimitRatio * 100).toFixed(2)}%).
          </p>
          <p>
            <b>{readiness.recommendation}</b>
          </p>
        </div>
      )}

      <div className="row">
        <h3>API keys</h3>
        <button
          onClick={() =>
            void act(async () => {
              const r = await api<{ key: string; note: string }>('POST', `/tenants/${tenant.id}/keys`, { label: 'admin ui' });
              setRevealed(r);
            })
          }
        >
          New key
        </button>
      </div>
      {revealed && (
        <div className="reveal">
          <p>Copy this key now. Only its hash is stored.</p>
          <code>{revealed.key}</code>
          <button className="link" onClick={() => setRevealed(null)}>
            Done
          </button>
        </div>
      )}
      <table className="compact">
        <thead>
          <tr>
            <th>Prefix</th>
            <th>State</th>
            <th>Last used</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {keys.map((k) => (
            <tr key={k.id}>
              <td className="mono">
                {k.prefix}
                {k.source === 'imported' && <span className="pill">imported</span>}
              </td>
              <td>
                <span className={`pill ${k.state}`}>{k.state}</span>
                {k.state === 'rotating' && <div className="muted">expires {ago(k.expiresAt)}</div>}
              </td>
              <td>{ago(k.lastUsedAt)}</td>
              <td className="actions">
                {(k.state === 'active' || k.state === 'rotating') && (
                  <>
                    {k.state === 'active' && (
                      <button
                        className="link"
                        title="Issue a new key; this one keeps working for 24 hours"
                        onClick={() =>
                          void act(async () => {
                            const r = await api<{ key: string }>('POST', `/keys/${k.id}/rotate`, { graceSeconds: 86400 });
                            setRevealed({ key: r.key, note: '' });
                          })
                        }
                      >
                        Rotate
                      </button>
                    )}
                    <button
                      className="link danger"
                      onClick={() => {
                        if (confirm(`Revoke ${k.prefix}? Calls using it fail immediately.`)) void act(() => api('POST', `/keys/${k.id}/revoke`));
                      }}
                    >
                      Revoke
                    </button>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </aside>
  );
}

function Plans({ plans }: { plans: Plan[] }) {
  return (
    <section>
      <table>
        <thead>
          <tr>
            <th>Plan</th>
            <th className="num">Burst</th>
            <th className="num">Refill / s</th>
            <th className="num">Sustained / min</th>
            <th className="num">Monthly units</th>
            <th>Metered price</th>
          </tr>
        </thead>
        <tbody>
          {plans.map((p) => (
            <tr key={p.id}>
              <td>
                <strong>{p.name}</strong> <span className="muted mono">{p.id}</span>
              </td>
              <td className="num">{fmt.format(p.burst)}</td>
              <td className="num">{fmt.format(p.refillPerSec)}</td>
              <td className="num">{fmt.format(p.sustainedPerMin)}</td>
              <td className="num">{fmt.format(p.monthlyQuota)}</td>
              <td className="mono">{p.stripePriceId ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">Burst is the token-bucket size; sustained is a 60-second sliding window. Both apply per tenant and route; the monthly quota applies per tenant.</p>
    </section>
  );
}

function Sparkline({ series }: { series: number[] }) {
  const max = Math.max(1, ...series);
  const w = 180;
  const h = 32;
  const pts = series.map((v, i) => `${(i / (series.length - 1)) * w},${h - (v / max) * (h - 2) - 1}`).join(' ');
  return (
    <svg width={w} height={h} className="spark" aria-label={`peak ${max} requests per second`}>
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function Usage({ tenants }: { tenants: Tenant[] }) {
  const [live, setLive] = useState<Live | null>(null);
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const l = await api<Live>('GET', '/usage/live');
        if (!stop) setLive(l);
      } catch {
        /* keep last */
      }
    };
    void tick();
    const id = setInterval(tick, 2000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, []);
  const month = new Date().toISOString().slice(0, 7);
  return (
    <section>
      <div className="row">
        <p className="muted small">Refreshes every 2 s. Requests/second covers this gateway replica; totals include all replicas once flushed.</p>
        <a className="button" href={`/admin/usage/export.csv?month=${month}`} onClick={(e) => void downloadCsv(e, month)}>
          Export {month} CSV
        </a>
      </div>
      <table>
        <thead>
          <tr>
            <th>Tenant</th>
            <th>Last 60 s</th>
            <th className="num">Now (req/s)</th>
            <th className="num">This hour</th>
            <th className="num">429s</th>
            <th className="num">Would-429 (shadow)</th>
            <th>Month to date</th>
          </tr>
        </thead>
        <tbody>
          {tenants.map((t) => {
            const u = live?.tenants[t.id];
            const series = live?.perSecond[t.id] ?? new Array(60).fill(0);
            const pct = u ? Math.min(100, (u.mtdUnits / t.plan.monthlyQuota) * 100) : 0;
            return (
              <tr key={t.id}>
                <td>
                  <strong>{t.name}</strong>
                  <div className="muted">
                    {t.plan.name} · {t.enforcement}
                  </div>
                </td>
                <td>
                  <Sparkline series={series.slice(0, -1)} />
                </td>
                <td className="num">{fmt.format(series.at(-2) ?? 0)}</td>
                <td className="num">{fmt.format(u?.hourRequests ?? 0)}</td>
                <td className="num">{fmt.format(u?.hourLimited ?? 0)}</td>
                <td className="num">{fmt.format(u?.hourShadowLimited ?? 0)}</td>
                <td>
                  <div className="meter" title={`${pct.toFixed(1)}% of monthly quota`}>
                    <div style={{ width: `${pct}%` }} />
                  </div>
                  <div className="muted small">
                    {fmt.format(u?.mtdUnits ?? 0)} / {fmt.format(t.plan.monthlyQuota)} units
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

/** The export needs the admin token, so fetch it and hand the browser a blob. */
async function downloadCsv(e: React.MouseEvent, month: string) {
  e.preventDefault();
  const res = await fetch(`/admin/usage/export.csv?month=${month}`, { headers: { authorization: `Bearer ${getToken()}` } });
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = `usage-${month}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}
