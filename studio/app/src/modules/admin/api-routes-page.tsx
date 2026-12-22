import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { RouteInfo } from '@kb-labs/studio-data-client';
import {
  UIAlert, UIButton, UIEmptyState, UIInput, UIPage, UIPageHeader, UISegmented, UISelect, UISkeleton, UITypographyText,
} from '@kb-labs/studio-ui-kit';
import { useDataSources } from '@/providers/data-sources-provider';
import { filterApiRoutes, groupApiRoutes, type ApiRouteGroup } from './platform-view-data';
import styles from './platform-views.module.css';

function RouteRow({ route }: { route: RouteInfo }) {
  return (
    <div className={styles.routeRow}>
      <span className={styles.method}>{route.method}</span>
      <code>{route.url}</code>
    </div>
  );
}

function RouteGroups({ groups }: { groups: ApiRouteGroup[] }) {
  return (
    <div className={styles.groups}>
      {groups.map(group => (
        <details key={group.path} open>
          <summary>{group.segment}</summary>
          <div className={styles.groupContent}>
            {group.routes.map(route => <RouteRow key={route.method + route.url} route={route} />)}
            <RouteGroups groups={group.children} />
          </div>
        </details>
      ))}
    </div>
  );
}

export function ApiRoutesPage() {
  const { system } = useDataSources();
  const routes = useQuery({
    queryKey: ['studio-platform-api-routes'],
    queryFn: () => system.getRoutes(),
    staleTime: 60_000,
    retry: false,
  });
  const [path, setPath] = useState('');
  const [method, setMethod] = useState('');
  const [view, setView] = useState<'list' | 'tree'>('list');
  const allRoutes = routes.data?.routes ?? [];
  const methods = useMemo(
    () => [...new Set(allRoutes.flatMap(route => route.method.split(',').map(value => value.trim())))].sort(),
    [allRoutes],
  );
  const filtered = useMemo(
    () => filterApiRoutes(allRoutes, path, method).sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method)),
    [allRoutes, path, method],
  );

  return (
    <UIPage width="wide">
      <UIPageHeader title="API routes" description="Browse the documented routes for this installation." />
      {routes.isLoading ? <UISkeleton active lines={6} /> : routes.isError ? (
        <UIAlert variant="error" showIcon message="Failed to load API routes" />
      ) : (
        <section className={styles.section}>
          <div className={styles.filters}>
            <UIInput placeholder="Filter by path" value={path} onChange={setPath} allowClear />
            <UISelect
              aria-label="HTTP method"
              value={method || 'all'}
              options={[{ label: 'All methods', value: 'all' }, ...methods.map(value => ({ label: value, value }))]}
              onChange={value => setMethod(value === 'all' ? '' : String(value))}
            />
            <UISegmented
              aria-label="Route view"
              value={view}
              options={[{ label: 'List', value: 'list' }, { label: 'Tree', value: 'tree' }]}
              onChange={value => setView(value === 'tree' ? 'tree' : 'list')}
            />
            <UIButton variant="text" onClick={() => { setPath(''); setMethod(''); }}>Clear filters</UIButton>
          </div>
          {allRoutes.length === 0 ? <UITypographyText type="secondary">No API routes available.</UITypographyText>
            : filtered.length === 0 ? (
              <UIEmptyState
                title="No matching routes"
                description="Adjust or clear the path and method filters."
              />
            )
            : view === 'tree' ? <RouteGroups groups={groupApiRoutes(filtered)} />
            : <div className={styles.routeList}>
                {filtered.map(route => <RouteRow key={route.method + route.url} route={route} />)}
              </div>}
        </section>
      )}
    </UIPage>
  );
}
