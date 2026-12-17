import { Navigate, useParams } from 'react-router-dom';
import { useHealthStatus, usePlatformConfig } from '@kb-labs/studio-data-client';
import { CheckCircleOutlined, CloseCircleOutlined, WarningOutlined } from '@ant-design/icons';
import {
  UIAlert, UIPage, UIPageHeader, UISkeleton, UITypographyText,
} from '@kb-labs/studio-ui-kit';
import { useDataSources } from '@/providers/data-sources-provider';
import { getConfigurationRows } from './platform-view-data';
import { PLATFORM_ADMIN_PATHS } from './platform-paths';
import styles from './platform-views.module.css';

function PlatformOverview({ mode, adapters }: {
  mode: string;
  adapters: Record<string, string | string[] | null>;
}) {
  const { system } = useDataSources();
  const health = useHealthStatus(system);
  const snapshot = health.data?.snapshot;
  const count = Object.values(adapters).reduce<number>((total, binding) =>
    total + (binding === null ? 0 : Array.isArray(binding) ? binding.length : 1), 0);

  return (
    <section className={styles.section}>
      <h2>Installation</h2>
      <dl className={styles.details}>
        <div><dt>Execution mode</dt><dd>{mode}</dd></div>
        <div><dt>Configured bindings</dt><dd>{count}</dd></div>
        <div>
          <dt>Health</dt>
          <dd>{health.isLoading ? 'Loading…' : snapshot?.status ?? 'Unavailable'}</dd>
        </div>
      </dl>
      <h2 className={styles.checkHeading}>Gateway checks</h2>
      {health.isLoading ? <p>Loading health checks…</p> : !snapshot ? <p>Health checks unavailable.</p>
        : snapshot.checks.length === 0 ? <p>No health checks reported.</p> : (
          <ul className={styles.checks}>
            {snapshot.checks.map(check => (
              <li key={check.id}>
                <span className={styles.checkName}>{check.id}</span>
                <span className={styles.checkStatus} data-status={check.status}>
                  {check.status === 'ok' ? <CheckCircleOutlined aria-hidden />
                    : check.status === 'warn' ? <WarningOutlined aria-hidden /> : <CloseCircleOutlined aria-hidden />}
                  {check.status}
                </span>
                {check.latencyMs !== undefined && <span className={styles.latency}>{check.latencyMs} ms</span>}
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}

function AdapterBindings({ adapters }: { adapters: Record<string, string | string[] | null> }) {
  const entries = Object.entries(adapters);
  return (
    <section className={styles.section}>
      <h2>Configured bindings</h2>
      {entries.length === 0 ? <p>No adapter bindings configured.</p> : (
        <dl className={styles.details}>
          {entries.map(([name, binding]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{binding === null ? 'Disabled' : Array.isArray(binding) ? binding.join(', ') : binding}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

function Configuration({ options, redacted }: { options: Record<string, unknown>; redacted: string[] }) {
  const rows = getConfigurationRows(options, redacted);
  const withheld = redacted.length > 0 || rows.some(row => row.value === 'Withheld');
  return (
    <section className={styles.section}>
      <h2>Read-only options</h2>
      {withheld && <p>Some values were withheld.</p>}
      {rows.length === 0 ? <p>No adapter options configured.</p> : (
        <dl className={styles.details}>
          {rows.map(row => (
            <div key={row.path}><dt>{row.path}</dt><dd>{row.value}</dd></div>
          ))}
        </dl>
      )}
    </section>
  );
}

export function PlatformOverviewPage() {
  const { platform } = useDataSources();
  const { data, isLoading, isError } = usePlatformConfig(platform);
  const { tab } = useParams<{ tab: string }>();
  if (tab && !['overview', 'adapters', 'configuration'].includes(tab)) {
    return <Navigate to={PLATFORM_ADMIN_PATHS.OVERVIEW} replace />;
  }

  const state = isLoading ? (
    <div role="status"><p>Loading platform configuration…</p><UISkeleton active lines={4} /></div>
  ) : isError ? (
    <UIAlert variant="error" showIcon message="Failed to load platform configuration" />
  ) : !data ? <UITypographyText type="secondary">No platform configuration available.</UITypographyText> : null;

  const tabKey = tab ?? 'overview';
  const title = tabKey === 'adapters' ? 'Adapters' : tabKey === 'configuration' ? 'Configuration' : 'Platform overview';
  const content = data && (tabKey === 'adapters' ? <AdapterBindings adapters={data.adapters} />
    : tabKey === 'configuration' ? <Configuration options={data.adapterOptions} redacted={data.redacted} />
    : <PlatformOverview mode={data.execution.mode} adapters={data.adapters} />);

  return (
    <UIPage>
      <UIPageHeader
        title={title}
        description={tabKey === 'adapters' ? 'Inspect the installation’s configured adapter bindings.'
          : tabKey === 'configuration' ? 'Inspect safe, read-only installation options.'
          : 'Inspect the installation and its configured adapters.'}
      />
      {state ?? content}
    </UIPage>
  );
}
