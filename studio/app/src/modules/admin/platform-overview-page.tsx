import { Link, Navigate, useParams } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { useHealthStatus, usePlatformConfig } from '@kb-labs/studio-data-client';
import {
  UIAccordion, UIAlert, UIIcon, UIPage, UIPageHeader, UISkeleton, UITypographyText,
} from '@kb-labs/studio-ui-kit';
import { useDataSources } from '@/providers/data-sources-provider';
import { getConfigurationRows } from './platform-view-data';
import { PLATFORM_ADMIN_PATHS } from './platform-paths';
import { PlatformAdaptersEditor } from './platform-adapters-editor';
import {
  formatConfigValueWithUnit,
  humanizeConfigPath,
  humanizeHealthCheckId,
  humanizeHealthStatus,
} from './humanize-config';
import styles from './platform-views.module.css';

function PlatformOverview({ mode, adapters, pendingRestart }: {
  mode: string;
  adapters: Record<string, string | string[] | null>;
  pendingRestart?: boolean;
}) {
  const { locale, t } = useLocale();
  const { system } = useDataSources();
  const health = useHealthStatus(system);
  const snapshot = health.data?.snapshot;
  const count = Object.values(adapters).reduce<number>((total, binding) =>
    total + (binding === null ? 0 : Array.isArray(binding) ? binding.length : 1), 0);

  return (
    <section className={styles.section}>
      {pendingRestart && (
        <UIAlert
          variant="warning"
          showIcon
          className={styles.alertSpaced}
          message={t('admin.platform.pendingRestartTitle', undefined, 'Pending restart')}
          description={
            <Link to={PLATFORM_ADMIN_PATHS.ADAPTERS}>
              {t('admin.platform.reviewPendingRestart', undefined, 'Review staged adapter changes and restart host')}
            </Link>
          }
        />
      )}
      <h2>{t('admin.platform.installation', undefined, 'Installation')}</h2>
      <div className={styles.panel}>
        <dl className={styles.details}>
          <div><dt>{t('admin.platform.executionMode', undefined, 'Execution mode')}</dt><dd>{mode}</dd></div>
          <div><dt>{t('admin.platform.configuredBindings', undefined, 'Configured bindings')}</dt><dd className={styles.tabular}>{count}</dd></div>
          <div>
            <dt>{t('admin.platform.health', undefined, 'Health')}</dt>
            <dd>
              {health.isLoading
                ? t('admin.platform.loadingValue', undefined, 'Loading…')
                : snapshot?.status
                  ? (
                      <span className={styles.checkStatus} data-status={snapshot.status === 'healthy' ? 'ok' : snapshot.status === 'degraded' ? 'warn' : 'error'}>
                        <UIIcon
                          name={snapshot.status === 'healthy' ? 'check-circle' : snapshot.status === 'degraded' ? 'alert-triangle' : 'x-circle'}
                          size="sm"
                          color={snapshot.status === 'healthy' ? 'success' : snapshot.status === 'degraded' ? 'warning' : 'error'}
                        />
                        {humanizeHealthStatus(snapshot.status, locale)}
                      </span>
                    )
                  : t('admin.platform.unavailable', undefined, 'Unavailable')}
            </dd>
          </div>
        </dl>
      </div>
      <h2 className={styles.checkHeading}>{t('admin.platform.gatewayChecks', undefined, 'Gateway checks')}</h2>
      {health.isLoading ? <p>{t('admin.platform.loadingChecks', undefined, 'Loading health checks…')}</p>
        : !snapshot ? <p>{t('admin.platform.checksUnavailable', undefined, 'Health checks unavailable.')}</p>
        : snapshot.checks.length === 0 ? <p>{t('admin.platform.noChecks', undefined, 'No health checks reported.')}</p> : (
          <div className={styles.panel}>
            <ul className={styles.checks}>
              {snapshot.checks.map(check => {
                const isAdapterCheck = check.id.startsWith('adapter:') || check.id.includes('adapter');
                const content = (
                  <>
                    <span className={styles.checkName}>{humanizeHealthCheckId(check.id, locale)}</span>
                    <span className={styles.checkStatus} data-status={check.status}>
                      {check.status === 'ok' ? <UIIcon name="check-circle" size="sm" color="success" />
                        : check.status === 'warn' ? <UIIcon name="alert-triangle" size="sm" color="warning" /> : <UIIcon name="x-circle" size="sm" color="error" />}
                      {humanizeHealthStatus(check.status, locale)}
                    </span>
                    <span className={styles.latency}>
                      {check.latencyMs !== undefined && check.latencyMs > 0
                        ? t('admin.platform.latencyMs', { value: check.latencyMs }, '{value} ms')
                        : '—'}
                    </span>
                  </>
                );
                return (
                  <li key={check.id}>
                    {isAdapterCheck ? (
                      <Link
                        to={PLATFORM_ADMIN_PATHS.ADAPTERS}
                        style={{ display: 'contents', color: 'inherit', textDecoration: 'none' }}
                      >
                        {content}
                      </Link>
                    ) : content}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
    </section>
  );
}

function Configuration({ options, redacted }: { options: Record<string, unknown>; redacted: string[] }) {
  const { locale, t } = useLocale();
  const rows = getConfigurationRows(options, redacted);
  const visibleRows = rows.filter((row) => row.value !== 'Withheld');
  const withheldRows = rows.filter((row) => row.value === 'Withheld');

  return (
    <section className={styles.section}>
      <h2>{t('admin.platform.readOnlyOptions', undefined, 'Read-only options')}</h2>
      {visibleRows.length === 0 ? (
        <p className={styles.mutedNote}>{t('admin.platform.noOptions', undefined, 'No adapter options configured.')}</p>
      ) : (
        <div className={styles.panel}>
          <dl className={styles.details}>
            {visibleRows.map(row => (
              <div key={row.path}>
                <dt>{humanizeConfigPath(row.path, locale)}</dt>
                <dd className={styles.tabular}>{formatConfigValueWithUnit(row.path, row.value, locale)}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {withheldRows.length > 0 && (
        <UIAccordion
          className={styles.accordionDisclosure}
          items={[{
            key: 'withheld',
            label: t(
              'admin.platform.withheldParamsTitle',
              { count: withheldRows.length },
              'Withheld parameters ({count})',
            ),
            children: (
              <div className={styles.disclosureBody}>
                <p className={styles.mutedNote}>
                  {t(
                    'admin.platform.withheldParamsDesc',
                    undefined,
                    'Sensitive paths and internal connection settings are withheld from this read-only view. Manage active providers on the Adapters page.',
                  )}{' '}
                  <Link to={PLATFORM_ADMIN_PATHS.ADAPTERS} className={styles.inlineLink}>
                    {t('admin.platform.configureAdaptersLink', undefined, 'Open Adapters →')}
                  </Link>
                </p>
                <ul className={styles.withheldList}>
                  {withheldRows.map(row => (
                    <li key={row.path}>
                      <span>{humanizeConfigPath(row.path, locale)}</span>
                      <code>{row.path}</code>
                    </li>
                  ))}
                </ul>
              </div>
            ),
          }]}
        />
      )}
    </section>
  );
}

export function PlatformOverviewPage() {
  const { t } = useLocale();
  const { platform } = useDataSources();
  const { data, isLoading, isError } = usePlatformConfig(platform);
  const { tab } = useParams<{ tab: string }>();
  if (tab && !['overview', 'adapters', 'configuration'].includes(tab)) {
    return <Navigate to={PLATFORM_ADMIN_PATHS.OVERVIEW} replace />;
  }

  const state = isLoading ? (
    <div role="status"><p>{t('admin.platform.loading', undefined, 'Loading platform configuration…')}</p><UISkeleton active lines={4} /></div>
  ) : isError ? (
    <UIAlert variant="error" showIcon message={t('admin.platform.loadError', undefined, 'Failed to load platform configuration')} />
  ) : !data ? (
    <UITypographyText type="secondary">
      {t('admin.platform.empty', undefined, 'No platform configuration available.')}
    </UITypographyText>
  ) : null;

  const tabKey = tab ?? 'overview';
  const title = tabKey === 'adapters'
    ? t('admin.platform.adaptersTitle', undefined, 'Adapters')
    : tabKey === 'configuration'
      ? t('admin.platform.configurationTitle', undefined, 'Configuration')
      : t('admin.platform.overviewTitle', undefined, 'Platform overview');
  const description = tabKey === 'adapters'
    ? t('admin.platform.adaptersDescription', undefined, 'Configure installed platform adapters and activate staged changes.')
    : tabKey === 'configuration'
      ? t('admin.platform.configurationDescription', undefined, 'Inspect safe, read-only installation options.')
      : t('admin.platform.overviewDescription', undefined, 'Inspect the installation and its configured adapters.');
  const content = tabKey === 'adapters'
    ? <PlatformAdaptersEditor />
    : data && (tabKey === 'configuration' ? <Configuration options={data.adapterOptions} redacted={data.redacted} />
      : <PlatformOverview mode={data.execution.mode} adapters={data.adapters} pendingRestart={data.pendingRestart?.required} />);

  const pageWidth = tabKey === 'adapters' || tabKey === 'configuration' ? 'narrow' : 'default';
  return (
    <UIPage width={pageWidth}>
      <UIPageHeader title={title} description={description} />
      {tabKey === 'adapters' ? content : (state ?? content)}
    </UIPage>
  );
}
