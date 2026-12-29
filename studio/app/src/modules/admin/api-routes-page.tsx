import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocale } from '@kb-labs/studio-hooks';
import type { RouteInfo } from '@kb-labs/studio-data-client';
import {
  UIAccordion, UIAlert, UIButton, UIEmptyState, UIIcon, UIInput, UIPage, UIPageHeader, UISegmented, UISelect, UISkeletonTable, UITypographyText,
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
      <UIAccordion
        ghost
        defaultActiveKey={groups.map(group => group.path)}
        items={groups.map(group => ({
          key: group.path,
          label: group.segment,
          children: (
            <div className={styles.groupContent}>
              {group.routes.map(route => <RouteRow key={route.method + route.url} route={route} />)}
              {group.children.length > 0 && <RouteGroups groups={group.children} />}
            </div>
          ),
        }))}
      />
    </div>
  );
}

export function ApiRoutesPage() {
  const { t } = useLocale();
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
      <UIPageHeader
        title={t('admin.apiRoutes.title', undefined, 'API routes')}
        description={t('admin.apiRoutes.description', undefined, 'Browse the documented routes for this installation.')}
        actions={(
          <UIButton
            variant="default"
            size="sm"
            icon={<UIIcon name="external-link" size="xs" />}
            href="/openapi-merged.json"
            target="_blank"
            rel="noreferrer"
          >
            OpenAPI JSON
          </UIButton>
        )}
      />
      {routes.isLoading ? (
        <UISkeletonTable
          columns={['84px', '1fr']}
          rows={8}
          showHeader={false}
          label={t('admin.apiRoutes.loading', undefined, 'Loading API routes…')}
        />
      ) : routes.isError ? (
        <UIAlert variant="error" showIcon message={t('admin.apiRoutes.loadError', undefined, 'Failed to load API routes')} />
      ) : (
        <section className={styles.section}>
          <div className={styles.filters}>
            <UIInput
              placeholder={t('admin.apiRoutes.filterPlaceholder', undefined, 'Filter by path')}
              value={path}
              onChange={setPath}
              allowClear
            />
            <UISelect
              aria-label={t('admin.apiRoutes.httpMethod', undefined, 'HTTP method')}
              value={method || 'all'}
              options={[
                { label: t('admin.apiRoutes.allMethods', undefined, 'All methods'), value: 'all' },
                ...methods.map(value => ({ label: value, value })),
              ]}
              onChange={value => setMethod(value === 'all' ? '' : String(value))}
            />
            <UISegmented
              aria-label={t('admin.apiRoutes.routeView', undefined, 'Route view')}
              value={view}
              options={[
                { label: t('admin.apiRoutes.viewList', undefined, 'List'), value: 'list' },
                { label: t('admin.apiRoutes.viewTree', undefined, 'Tree'), value: 'tree' },
              ]}
              onChange={value => setView(value === 'tree' ? 'tree' : 'list')}
            />
            <UIButton variant="text" onClick={() => { setPath(''); setMethod(''); }}>
              {t('admin.apiRoutes.clearFilters', undefined, 'Clear filters')}
            </UIButton>
            {allRoutes.length > 0 && (
              <span className={styles.routeCount}>
                {t('admin.apiRoutes.routeCount', { count: filtered.length }, '{count} routes')}
              </span>
            )}
          </div>
          {allRoutes.length === 0 ? (
            <div className={styles.panel}>
              <div className={styles.emptyPanel}>
                <UITypographyText type="secondary">
                  {t('admin.apiRoutes.empty', undefined, 'No API routes available.')}
                </UITypographyText>
              </div>
            </div>
          ) : filtered.length === 0 ? (
            <div className={styles.panel}>
              <div className={styles.emptyPanel}>
                <UIEmptyState
                  title={t('admin.apiRoutes.noMatchesTitle', undefined, 'No matching routes')}
                  description={t('admin.apiRoutes.noMatchesDescription', undefined, 'Adjust or clear the path and method filters.')}
                />
              </div>
            </div>
          ) : (
            <div className={styles.panel}>
              {view === 'tree' ? (
                <RouteGroups groups={groupApiRoutes(filtered)} />
              ) : (
                <div className={styles.routeList}>
                  {filtered.map(route => <RouteRow key={route.method + route.url} route={route} />)}
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </UIPage>
  );
}
