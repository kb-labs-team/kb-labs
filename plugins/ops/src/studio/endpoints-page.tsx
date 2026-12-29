import React from 'react';
import {
  UIAlert,
  UIButton,
  UIIcon,
  UIPage,
  UIPageHeader,
  UISkeletonTable,
  UIStack,
  UITable,
  useData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import {
  formatRelativeTime,
  formatShortDate,
  type EndpointSummary,
  type HostCertRow,
} from './types';
import { StatusDot, Surface, type StatusTone } from './ui-primitives';
import styles from './endpoints-page.module.css';

interface EndpointsPayload {
  endpoints: EndpointSummary[];
  hostCerts?: HostCertRow[];
  checkedAt: string;
}

function tlsTone(days: number): StatusTone {
  if (days <= 5) { return 'error'; }
  if (days <= 14) { return 'warn'; }
  return 'ok';
}

export default function EndpointsPage() {
  const { t, locale } = usePluginI18n('@kb-labs/ops');
  const { data, isLoading, error, refetch } = useData<EndpointsPayload>('/v1/plugins/ops/endpoints', { retry: false });

  const healthyCount = (data?.endpoints ?? []).filter((ep) => ep.ok).length;
  const totalCount = data?.endpoints.length ?? 0;
  const minTls = (data?.endpoints ?? [])
    .map((e) => e.tlsDaysRemaining)
    .filter((d): d is number => d !== undefined)
    .sort((a, b) => a - b)[0];
  const hostCerts = data?.hostCerts ?? [];

  return (
    <UIPage>
      <UIPageHeader
        title={t('endpoints.title', undefined, 'Endpoints & TLS')}
        description={
          data
            ? `${t('endpoints.summary', { healthy: healthyCount, total: totalCount }, '{healthy}/{total} reachable')}${minTls !== undefined ? t('endpoints.summaryMinTls', { days: minTls }, ' · nearest TLS expiry {days}d') : ''}${t('endpoints.summaryChecked', { time: formatRelativeTime(data.endpoints[0]?.checkedAt ?? data.checkedAt, t) }, ' · checked {time}')}`
            : undefined
        }
        actions={
          <UIButton icon={<UIIcon name="ReloadOutlined" />} onClick={() => void refetch()}>
            {t('common.refresh', undefined, 'Refresh')}
          </UIButton>
        }
      />
      {isLoading ? (
        <UISkeletonTable columns={['2fr', '120px', '120px', '100px']} rows={5} />
      ) : error || !data ? (
        <UIAlert
          variant="error"
          message={t('endpoints.unavailable', undefined, 'Endpoint probes unavailable')}
          description={error?.message}
          action={<UIButton onClick={() => void refetch()}>{t('common.retry', undefined, 'Retry')}</UIButton>}
        />
      ) : (
        <UIStack spacing={5} align="stretch">
          <Surface
            title={t('endpoints.httpsTitle', undefined, 'HTTPS Endpoints')}
            subtitle={t('endpoints.httpsSubtitle', { count: totalCount }, '{count} configured')}
            noPadding
          >
            <UITable<EndpointSummary>
              ariaLabel={t('endpoints.tableAriaLabel', undefined, 'HTTPS endpoints')}
              dataSource={data.endpoints}
              rowKey="endpointId"
              tableLayout="fixed"
              pagination={false}
              mobileCardRender={(row) => {
                const statusLabel = row.statusCode !== undefined
                  ? t('common.httpCode', { code: row.statusCode }, 'HTTP {code}')
                  : t('endpoints.errorStatus', undefined, 'ERROR');
                const tlsToneValue = row.tlsDaysRemaining !== undefined ? tlsTone(row.tlsDaysRemaining) : 'neutral';
                return (
                  <div className="kb-ops-mobile-card">
                    <div className="kb-ops-mobile-card-row">
                      <div className={styles.nameRow}>
                        <StatusDot tone={row.ok ? 'ok' : 'error'} label={row.ok ? t('status.reachable', undefined, 'reachable') : t('status.error', undefined, 'error')} />
                        <span className={`kb-ops-table-ellipsis ${styles.endpointTitle}`}>
                          {row.label ?? row.endpointId}
                        </span>
                      </div>
                      <span className={styles.statusMono} style={{ color: row.ok ? 'var(--text-secondary)' : 'var(--error)' }}>
                        {statusLabel}
                      </span>
                    </div>
                    <div className={`kb-ops-table-ellipsis ${styles.urlText}`} title={row.url}>
                      {row.url}
                    </div>
                    <div className="kb-ops-mobile-card-meta">
                      <span>{row.latencyMs !== undefined ? t('common.ms', { value: row.latencyMs }, '{value} ms') : '—'}</span>
                      <span style={{ color: tlsToneValue === 'error' ? 'var(--error)' : tlsToneValue === 'warn' ? 'var(--warning)' : 'var(--text-secondary)' }}>
                        TLS: {row.tlsDaysRemaining !== undefined ? t('common.daysShort', { count: row.tlsDaysRemaining }, '{count}d') : row.tlsError ? t('common.unavailable', undefined, 'unavailable') : '—'}
                      </span>
                      <span>{formatRelativeTime(row.checkedAt, t)}</span>
                    </div>
                  </div>
                );
              }}
              columns={[
                {
                  key: 'endpointId',
                  title: t('endpoints.colEndpoint', undefined, 'Endpoint'),
                  ellipsis: true,
                  render: (_, row) => (
                    <div className={styles.minWidth0}>
                      <div className={`kb-ops-table-ellipsis ${styles.endpointTitle}`}>
                        {row.label ?? row.endpointId}
                      </div>
                      {row.url.startsWith('http://') || row.url.startsWith('https://') ? (
                        <a
                          href={row.url}
                          target="_blank"
                          rel="noreferrer"
                          title={row.url}
                          className={`kb-ops-table-ellipsis ${styles.urlText}`}
                        >
                          {row.url}
                        </a>
                      ) : (
                        <span
                          title={row.url}
                          className={`kb-ops-table-ellipsis ${styles.urlText}`}
                        >
                          {row.url}
                        </span>
                      )}
                    </div>
                  ),
                },
                {
                  key: 'status',
                  title: t('endpoints.colStatus', undefined, 'Status'),
                  width: 108,
                  render: (_, row) => (
                    <span
                      className={styles.statusCell}
                      style={{ color: row.ok ? 'var(--text-secondary)' : 'var(--error)' }}
                    >
                      <StatusDot
                        tone={row.ok ? 'ok' : 'error'}
                        label={row.ok ? t('status.reachable', undefined, 'reachable') : t('status.error', undefined, 'error')}
                      />
                      {row.statusCode !== undefined
                        ? t('common.httpCode', { code: row.statusCode }, 'HTTP {code}')
                        : t('endpoints.errorStatus', undefined, 'ERROR')}
                    </span>
                  ),
                },
                {
                  key: 'latencyMs',
                  title: t('endpoints.colLatency', undefined, 'Latency'),
                  width: 82,
                  align: 'right',
                  render: (_, row) => (
                    <span className={styles.latencyText}>
                      {row.latencyMs !== undefined ? t('common.ms', { value: row.latencyMs }, '{value} ms') : '—'}
                    </span>
                  ),
                },
                {
                  key: 'tls',
                  title: t('endpoints.colTlsExpiry', undefined, 'TLS expiry'),
                  width: 152,
                  render: (_, row) => {
                    if (row.tlsDaysRemaining !== undefined) {
                      const tone = tlsTone(row.tlsDaysRemaining);
                      return (
                        <span
                          className={`kb-ops-table-ellipsis ${styles.tlsText}`}
                          style={{
                            color: tone === 'error' ? 'var(--error)' : tone === 'warn' ? 'var(--warning)' : 'var(--text-secondary)',
                          }}
                        >
                          {t('common.daysShort', { count: row.tlsDaysRemaining }, '{count}d')}
                          {row.tlsNotAfter ? (
                            <span className={styles.mutedInline}> · {formatShortDate(row.tlsNotAfter, locale)}</span>
                          ) : null}
                        </span>
                      );
                    }
                    return row.tlsError ? (
                      <span title={row.tlsError} className={styles.tlsUnavailable}>
                        {t('common.unavailable', undefined, 'unavailable')}
                      </span>
                    ) : (
                      <span className={styles.mutedInline}>—</span>
                    );
                  },
                },
                {
                  key: 'checkedAt',
                  title: t('endpoints.colChecked', undefined, 'Checked'),
                  width: 108,
                  responsive: ['md'],
                  align: 'right',
                  dataIndex: 'checkedAt',
                  render: (val: unknown) => {
                    const iso = String(val);
                    return (
                      <span title={iso} className={styles.checkedText}>
                        {formatRelativeTime(iso, t)}
                      </span>
                    );
                  },
                },
              ]}
            />
          </Surface>

          {hostCerts.length > 0 && (
            <Surface
              title={t('endpoints.hostCertsTitle', undefined, 'Host TLS Certificates')}
              subtitle={t('endpoints.hostCertsSubtitle', { count: hostCerts.length }, '{count} discovered on hosts')}
              noPadding
            >
              <UITable<HostCertRow>
                ariaLabel={t('endpoints.hostCertsAriaLabel', undefined, 'Host TLS certificates')}
                dataSource={hostCerts}
                rowKey={(r) => `${r.hostId}:${r.name}`}
                tableLayout="fixed"
                pagination={false}
                mobileCardRender={(row) => {
                  const tone = tlsTone(row.daysRemaining);
                  return (
                    <div className="kb-ops-mobile-card">
                      <div className="kb-ops-mobile-card-row">
                        <span className={`kb-ops-table-ellipsis ${styles.certName}`}>
                          {row.name}
                        </span>
                        <span className={styles.certDaysMobile} style={{ color: tone === 'error' ? 'var(--error)' : tone === 'warn' ? 'var(--warning)' : 'var(--text-secondary)' }}>
                          <StatusDot tone={tone} label={t('endpoints.daysLeftAria', { days: row.daysRemaining }, '{days, plural, one {# day left} other {# days left}}')} />
                          {t('common.daysShort', { count: row.daysRemaining }, '{count}d')}
                        </span>
                      </div>
                      <div className="kb-ops-mobile-card-meta">
                        <span>{row.hostLabel}</span>
                        <span>{formatShortDate(row.notAfter, locale)}</span>
                      </div>
                    </div>
                  );
                }}
                columns={[
                  {
                    key: 'hostLabel',
                    title: t('endpoints.colHost', undefined, 'Host'),
                    width: 140,
                    responsive: ['md'],
                    ellipsis: true,
                    render: (_, row) => (
                      <span className={`kb-ops-table-ellipsis ${styles.hostText}`}>
                        {row.hostLabel}
                      </span>
                    ),
                  },
                  {
                    key: 'name',
                    title: t('endpoints.colCertificate', undefined, 'Certificate'),
                    dataIndex: 'name',
                    ellipsis: true,
                    render: (val: unknown) => (
                      <span className={`kb-ops-table-ellipsis ${styles.certName}`} title={String(val)}>
                        {String(val)}
                      </span>
                    ),
                  },
                  {
                    key: 'notAfter',
                    title: t('endpoints.colExpires', undefined, 'Expires'),
                    width: 132,
                    render: (_, row) => (
                      <span className={styles.expiresText}>
                        {formatShortDate(row.notAfter, locale)}
                      </span>
                    ),
                  },
                  {
                    key: 'daysRemaining',
                    title: t('endpoints.colDaysRemaining', undefined, 'Days remaining'),
                    width: 118,
                    align: 'right',
                    render: (_, row) => {
                      const tone = tlsTone(row.daysRemaining);
                      return (
                        <span
                          className={styles.certDaysCell}
                          style={{
                            color: tone === 'error' ? 'var(--error)' : tone === 'warn' ? 'var(--warning)' : 'var(--text-secondary)',
                          }}
                        >
                          <StatusDot
                            tone={tone}
                            label={t('endpoints.daysLeftAria', { days: row.daysRemaining }, '{days, plural, one {# day left} other {# days left}}')}
                          />
                          {t('common.daysShort', { count: row.daysRemaining }, '{count}d')}
                        </span>
                      );
                    },
                  },
                ]}
              />
            </Surface>
          )}
        </UIStack>
      )}
    </UIPage>
  );
}
