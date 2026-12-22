export interface Plan {
  id: string;
  name: string;
  burst: number;
  refillPerSec: number;
  sustainedPerMin: number;
  monthlyQuota: number;
  stripePriceId: string | null;
}
export interface Tenant {
  id: string;
  slug: string;
  name: string;
  status: 'active' | 'suspended';
  enforcement: 'shadow' | 'enforce';
  stripeCustomerId: string | null;
  plan: Plan;
  activeKeys: number;
}
export interface ApiKey {
  id: string;
  prefix: string;
  label: string;
  source: 'issued' | 'imported';
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  state: 'active' | 'rotating' | 'expired' | 'revoked';
}
export interface Live {
  at: string;
  tenants: Record<string, { mtdUnits: number; hourRequests: number; hourLimited: number; hourShadowLimited: number }>;
  perSecond: Record<string, number[]>;
}
export interface Readiness {
  tenant: string;
  requests: number;
  wouldLimit: number;
  wouldLimitRatio: number;
  recommendation: string;
  routes: { route: string; requests: number; wouldLimit: number; worstHour: number }[];
}

const TOKEN_KEY = 'tgw-admin-token';
export const getToken = () => sessionStorage.getItem(TOKEN_KEY) ?? '';
export const setToken = (t: string) => sessionStorage.setItem(TOKEN_KEY, t);

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/admin${path}`, {
    method,
    headers: { authorization: `Bearer ${getToken()}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new ApiError(res.status, err.error ?? res.statusText);
  }
  return res.status === 204 ? (undefined as T) : res.json();
}
