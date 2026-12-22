import type { Route } from '../store.js';

/** Longest-prefix match; a tenant's own route beats a global route of the same or shorter prefix. */
export class RouteTable {
  private routes: Route[] = [];

  load(routes: Route[]): void {
    this.routes = [...routes].sort((a, b) => b.pathPrefix.length - a.pathPrefix.length || Number(b.tenantId !== null) - Number(a.tenantId !== null));
  }

  all(): Route[] {
    return this.routes;
  }

  match(tenantId: string, path: string): Route | null {
    let globalHit: Route | null = null;
    for (const r of this.routes) {
      if (!prefixMatches(r.pathPrefix, path)) continue;
      if (r.tenantId === tenantId) return r;
      if (r.tenantId === null && !globalHit) globalHit = r;
    }
    return globalHit;
  }
}

function prefixMatches(prefix: string, path: string): boolean {
  if (!path.startsWith(prefix)) return false;
  // '/payments' matches '/payments' and '/payments/123' but not '/paymentsx'.
  return prefix.endsWith('/') || path.length === prefix.length || path[prefix.length] === '/' || path[prefix.length] === '?';
}
