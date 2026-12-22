import { Navigate, useParams } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { useHealthStatus, usePlatformConfig } from '@kb-labs/studio-data-client';
import {
  UIAlert, UIIcon, UIPage, UIPageHeader, UISkeleton, UITypographyText,
} from '@kb-labs/studio-ui-kit';
import { useDataSources } from '@/providers/data-sources-provider';
import { getConfigurationRows } from './platform-view-data';
import { PLATFORM_ADMIN_PATHS } from './platform-paths';
import styles from './platform-views.module.css';

function PlatformOverview({ mode, adapters }: {
  mode: string;
  adapters: Record<string, string | string[] | null>;
}) {
  const { t } = useLocale();
  const { system } = useDataSources();
  const health = useHealthStatus(system);
  const snapshot = health.data?.snapshot;
  const count = Object.values(adapters).reduce<number>((total, binding) =>
    total + (binding === null ? 0 : Array.isArray(binding) ? binding.length : 1), 0);

  return (
    <section className={styles.section}>
      <h2>{t('admin.platform.installation', undefined, 'Installation')}</h2>
      <dl className={styles.details}>
        <div><dt>{t('admin.platform.executionMode', undefined, 'Execution mode')}</dt><dd>{mode}</dd></div>
        <div><dt>{t('admin.platform.configuredBindings', undefined, 'Configured bindings')}</dt><dd>{count}</dd></div>
        <div>
          <dt>{t('admin.platform.health', undefined, 'Health')}</dt>
          <dd>
            {health.isLoading
              ? t('admin.platform.loadingValue', undefined, 'Loading…')
              : snapshot?.status ?? t('admin.platform.unavailable', undefined, 'Unavailable')}
          </dd>
        </div>
      </dl>
      <h2 className={styles.checkHeading}>{t('admin.platform.gatewayChecks', undefined, 'Gateway checks')}</h2>
      {health.isLoading ? <p>{t('admin.platform.loadingChecks', undefined, 'Loading health checks…')}</p>
        : !snapshot ? <p>{t('admin.platform.checksUnavailable', undefined, 'Health checks unavailable.')}</p>
        : snapshot.checks.length === 0 ? <p>{t('admin.platform.noChecks', undefined, 'No health checks reported.')}</p> : (
          <ul className={styles.checks}>
            {snapshot.checks.map(check => (
              <li key={check.id}>
                <span className={styles.checkName}>{check.id}</span>
                <span className={styles.checkStatus} data-status={check.status}>
                  {check.status === 'ok' ? <UIIcon name="check-circle" size="sm" color="success" />
                    : check.status === 'warn' ? <UIIcon name="alert-triangle" size="sm" color="warning" /> : <UIIcon name="x-circle" size="sm" color="error" />}
                  {check.status}
                </span>
                {check.latencyMs !== undefined && (
                  <span className={styles.latency}>
                    {t('admin.platform.latencyMs', { value: check.latencyMs }, '{value} ms')}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}

function AdapterBindings({ adapters }: { adapters: Record<string, string | string[] | null> }) {
  const { t } = useLocale();
  const entries = Object.entries(adapters);
  return (
    <section className={styles.section}>
      <h2>{t('admin.platform.configuredBindings', undefined, 'Configured bindings')}</h2>
      {entries.length === 0 ? <p>{t('admin.platform.noBindings', undefined, 'No adapter bindings configured.')}</p> : (
        <dl className={styles.details}>
          {entries.map(([name, binding]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>
                {binding === null
                  ? t('admin.platform.disabled', undefined, 'Disabled')
                  : Array.isArray(binding) ? binding.join(', ') : binding}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

function Configuration({ options, redacted }: { options: Record<string, unknown>; redacted: string[] }) {
  const { t } = useLocale();
  const rows = getConfigurationRows(options, redacted);
  const withheld = redacted.length > 0 || rows.some(row => row.value === 'Withheld');
  return (
    <section className={styles.section}>
      <h2>{t('admin.platform.readOnlyOptions', undefined, 'Read-only options')}</h2>
      {withheld && <p>{t('admin.platform.someWithheld', undefined, 'Some values were withheld.')}</p>}
      {rows.length === 0 ? <p>{t('admin.platform.noOptions', undefined, 'No adapter options configured.')}</p> : (
        <dl className={styles.details}>
          {rows.map(row => (
            <div key={row.path}>
              <dt>{row.path}</dt>
              <dd>{row.value === 'Withheld' ? t('admin.platform.withheld', undefined, 'Withheld') : row.value}</dd>
            </div>
          ))}
        </dl>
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
    ? t('admin.platform.adaptersDescription', undefined, 'Inspect the installation’s configured adapter bindings.')
    : tabKey === 'configuration'
      ? t('admin.platform.configurationDescription', undefined, 'Inspect safe, read-only installation options.')
      : t('admin.platform.overviewDescription', undefined, 'Inspect the installation and its configured adapters.');
  const content = data && (tabKey === 'adapters' ? <AdapterBindings adapters={data.adapters} />
    : tabKey === 'configuration' ? <Configuration options={data.adapterOptions} redacted={data.redacted} />
    : <PlatformOverview mode={data.execution.mode} adapters={data.adapters} />);

  return (
    <UIPage>
      <UIPageHeader title={title} description={description} />
      {state ?? content}
    </UIPage>
  );
}
