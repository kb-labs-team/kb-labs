import { useEffect, useRef, useSyncExternalStore } from 'react';
import { matchPath, useLocation } from 'react-router-dom';
import { useAuth } from '@/auth/auth-provider';
import { useProjectContext } from '@/providers/project-context-provider';

interface RecentPackage {
  identity: string;
  name: string;
  path: string;
  icon?: string;
}

const empty: RecentPackage[] = [];
const visits = new Map<string, RecentPackage[]>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function useVisitScope() {
  const { projectId } = useProjectContext();
  const auth = useAuth();
  const user = auth.status === 'authenticated' ? [auth.user.tenantId, auth.user.userId] : null;
  return projectId && user ? JSON.stringify([projectId, ...user]) : null;
}

function safeReturnTo(search: string) {
  const candidate = new URLSearchParams(search).get('returnTo');
  return candidate && (candidate === '/marketplace' || candidate.startsWith('/marketplace?'))
    ? candidate : '/marketplace';
}

function detailPath(pathname: string) {
  if (matchPath('/marketplace/mcp/:serverId', pathname)
    || matchPath('/marketplace/package/:scope/:name', pathname)
    || matchPath('/marketplace/package/:name', pathname)
    || matchPath('/marketplace/installed/:kind/:packageId', pathname)
    || matchPath('/marketplace/registry/:handle/:name', pathname)) return pathname;
  const plugin = matchPath('/marketplace/:pluginId/:tab', pathname)
    ?? matchPath('/marketplace/:pluginId', pathname);
  return plugin?.params.pluginId ? '/marketplace/' + pathname.split('/')[2] : null;
}

/** Record a successfully loaded package without making another request. */
export function useMarketplaceVisit(name: string | undefined, identity?: string, icon?: string) {
  const scope = useVisitScope();
  const { pathname, search, key: navigation } = useLocation();
  const visit = useRef({ navigation, scope });
  useEffect(() => {
    // A project switch can leave the same details mounted. Only navigation counts as a visit.
    if (visit.current.navigation !== navigation) visit.current = { navigation, scope };
    if (visit.current.scope !== scope) return;
    const path = detailPath(pathname);
    if (!scope || !name || !path) return;
    const target = path + '?returnTo=' + encodeURIComponent(safeReturnTo(search));
    const key = identity ?? path;
    const previous = visits.get(scope) ?? empty;
    if (previous[0]?.identity === key && previous[0].name === name && previous[0].path === target && previous[0].icon === icon) return;
    visits.set(scope, [{ identity: key, name, path: target, ...(icon ? { icon } : {}) }, ...previous.filter(item => item.identity !== key)].slice(0, 20));
    listeners.forEach(listener => listener());
  }, [navigation, scope, pathname, search, name, identity, icon]);
}

export function useRecentMarketplacePackages() {
  const scope = useVisitScope();
  return useSyncExternalStore(subscribe, () => scope ? visits.get(scope) ?? empty : empty, () => empty);
}
