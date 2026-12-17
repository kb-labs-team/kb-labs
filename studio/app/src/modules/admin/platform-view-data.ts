import type { RouteInfo } from '@kb-labs/studio-data-client';

export interface ConfigurationRow {
  path: string;
  value: string;
}

export function getConfigurationRows(
  options: Record<string, unknown>,
  redacted: string[],
): ConfigurationRow[] {
  const rows: ConfigurationRow[] = [];
  const withheld = new Set(redacted);
  const sensitive = /secret|password|token|key|credential|authorization|auth/i;

  function visit(value: unknown, path: string, key: string): void {
    if (withheld.has(path) || sensitive.test(key) || value === '***REDACTED***') {
      rows.push({ path, value: 'Withheld' });
    } else if (value !== null && typeof value === 'object' && Object.keys(value).length > 0) {
      for (const [childKey, child] of Object.entries(value)) {
        visit(child, path ? `${path}.${childKey}` : childKey, childKey);
      }
    } else {
      rows.push({ path, value: typeof value === 'object' ? JSON.stringify(value) : String(value) });
    }
  }

  for (const [key, value] of Object.entries(options)) visit(value, key, key);
  for (const path of redacted) {
    if (!rows.some(row => row.path === path || path.startsWith(row.path + '.'))) {
      rows.push({ path, value: 'Withheld' });
    }
  }
  return rows;
}

export function filterApiRoutes(routes: RouteInfo[], path: string, method: string): RouteInfo[] {
  const query = path.trim().toLowerCase();
  return routes.filter(route =>
    route.url.toLowerCase().includes(query)
    && (!method || route.method.split(',').some(value => value.trim().toUpperCase() === method.toUpperCase())),
  );
}

export interface ApiRouteGroup {
  segment: string;
  path: string;
  routes: RouteInfo[];
  children: ApiRouteGroup[];
}

export function groupApiRoutes(routes: RouteInfo[]): ApiRouteGroup[] {
  const roots: ApiRouteGroup[] = [];
  for (const route of routes) {
    if (route.url === '/') {
      let root = roots.find(group => group.path === '/');
      if (!root) {
        root = { segment: '/', path: '/', routes: [], children: [] };
        roots.push(root);
      }
      root.routes.push(route);
      continue;
    }
    let children = roots;
    let path = '';
    for (const segment of route.url.split('/').filter(Boolean)) {
      path += `/${segment}`;
      let group = children.find(item => item.segment === segment);
      if (!group) {
        group = { segment, path, routes: [], children: [] };
        children.push(group);
      }
      if (path === route.url.replace(/\/$/, '')) group.routes.push(route);
      children = group.children;
    }
  }
  function sort(groups: ApiRouteGroup[]): void {
    groups.sort((a, b) => a.segment.localeCompare(b.segment));
    for (const group of groups) sort(group.children);
  }
  sort(roots);
  return roots;
}
