import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocale } from '@kb-labs/studio-hooks';
import type { RouteInfo } from '@kb-labs/studio-data-client';
import {
  UIAlert,
  UIButton,
  UICopyButton,
  UIEmptyState,
  UIIcon,
  UIInput,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISelect,
  UISkeletonTable,
  UITypographyText,
} from '@kb-labs/studio-ui-kit';
import { useDataSources } from '@/providers/data-sources-provider';
import { buildCompactRouteSections, filterApiRoutes } from './platform-view-data';
import styles from './platform-views.module.css';

function methodBadgeClass(method: string): string {
  switch (method.toUpperCase()) {
    case 'GET':
    case 'HEAD':
      return `${styles.method} ${styles.methodGet}`;
    case 'POST':
      return `${styles.method} ${styles.methodPost}`;
    case 'PUT':
    case 'PATCH':
      return `${styles.method} ${styles.methodPut}`;
    case 'DELETE':
      return `${styles.method} ${styles.methodDelete}`;
    default:
      return styles.method ?? '';
  }
}

function renderRouteUrl(url: string) {
  const parts = url.split(/(\{[A-Za-z0-9_]+\}|:[A-Za-z0-9_]+)/g);
  return parts.map((part, index) =>
    part.startsWith(':') || (part.startsWith('{') && part.endsWith('}')) ? (
      <span key={`${part}-${index}`} className={styles.routeParam}>{part}</span>
    ) : (
      <span key={`${index}`}>{part}</span>
    ),
  );
}

function RouteRow({ route }: { route: RouteInfo }) {
  const methodList = route.method
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);

  return (
    <div className={styles.routeRow}>
      <div className={styles.methodGroup}>
        {methodList.map(verb => (
          <span key={verb} className={methodBadgeClass(verb)}>{verb}</span>
        ))}
      </div>
      <code className={styles.routeUrl}>{renderRouteUrl(route.url)}</code>
      <span className={styles.routeCopy}>
        <UICopyButton value={route.url} size="small" />
      </span>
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
  const [collapsedPrefixes, setCollapsedPrefixes] = useState<Set<string>>(() => new Set());
  const allRoutes = routes.data?.routes ?? [];
  const methods = useMemo(
    () => [...new Set(allRoutes.flatMap(route => route.method.split(',').map(value => value.trim())))].sort(),
    [allRoutes],
  );
  const filtered = useMemo(
    () => filterApiRoutes(allRoutes, path, method).sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method)),
    [allRoutes, path, method],
  );
  const sections = useMemo(() => buildCompactRouteSections(filtered), [filtered]);
  const hasActiveFilters = path.trim() !== '' || method !== '';
  const allCollapsed = sections.length > 0 && sections.every(section => collapsedPrefixes.has(section.prefix));

  function toggleSection(prefix: string) {
    setCollapsedPrefixes(prev => {
      const next = new Set(prev);
      if (next.has(prefix)) {
        next.delete(prefix);
      } else {
        next.add(prefix);
      }
      return next;
    });
  }

  function handleToggleAll() {
    if (allCollapsed) {
      setCollapsedPrefixes(new Set());
    } else {
      setCollapsedPrefixes(new Set(sections.map(section => section.prefix)));
    }
  }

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
              prefix={<UIIcon name="search" size="xs" />}
              value={path}
              onChange={setPath}
              allowClear
            />
            <UISelect
              aria-label={t('admin.apiRoutes.httpMethod', undefined, 'HTTP method')}
              style={{ width: 132 }}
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
            {hasActiveFilters && (
              <UIButton variant="text" onClick={() => { setPath(''); setMethod(''); }}>
                {t('admin.apiRoutes.clearFilters', undefined, 'Clear filters')}
              </UIButton>
            )}
            {view === 'tree' && sections.length > 1 && (
              <UIButton variant="text" size="small" onClick={handleToggleAll}>
                {allCollapsed
                  ? t('admin.apiRoutes.expandAll', undefined, 'Expand all')
                  : t('admin.apiRoutes.collapseAll', undefined, 'Collapse all')}
              </UIButton>
            )}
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
                <div className={styles.routeSections}>
                  {sections.map(section => {
                    const isOpen = !collapsedPrefixes.has(section.prefix);
                    return (
                      <div key={section.prefix} className={styles.routeSection}>
                        <button
                          type="button"
                          className={styles.routeSectionHeader}
                          aria-expanded={isOpen}
                          onClick={() => toggleSection(section.prefix)}
                        >
                          <span className={styles.routeSectionLeft}>
                            <UIIcon
                              name={isOpen ? 'chevron-down' : 'chevron-right'}
                              size="xs"
                              className={styles.routeSectionChevron}
                            />
                            <code className={styles.routeSectionPrefix}>{section.prefix}</code>
                          </span>
                          <span className={styles.routeSectionCount}>{section.routes.length}</span>
                        </button>
                        {isOpen && (
                          <div className={styles.routeSectionBody}>
                            {section.routes.map(route => (
                              <RouteRow key={route.method + route.url} route={route} />
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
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
