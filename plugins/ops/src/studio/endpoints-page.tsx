import React from 'react';
import {
  UIAlert,
  UIButton,
  UIIcon,
  UIPage,
  UIPageHeader,
  UISkeleton,
  UIStack,
  UITable,
  useData,
} from '@kb-labs/sdk/studio';
import {
  formatRelativeTime,
  formatShortDate,
  type EndpointSummary,
  type HostCertRow,
} from './types';
import { MONO_FONT, StatusDot, Surface, type StatusTone } from './ui-primitives';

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
  const { data, isLoading, error, refetch } = useData<EndpointsPayload>('/v1/plugins/ops/endpoints', { retry: false });

  const healthyCount = (data?.endpoints ?? []).filter((ep) => ep.ok).length;
  const totalCount = data?.endpoints.length ?? 0;
  const minTls = (data?.endpoints ?? [])
    .map((e) => e.tlsDaysRemaining)
    .filter((d): d is number => d !== undefined)
    .sort((a, b) => a - b)[0];
  const hostCerts = data?.hostCerts ?? [];

  return (
    <UIPage width="full">
      <UIPageHeader
        title="Endpoints & TLS"
        description={
          data
            ? `${healthyCount}/${totalCount} reachable${minTls !== undefined ? ` · nearest TLS expiry ${minTls}d` : ''} · checked ${formatRelativeTime(data.endpoints[0]?.checkedAt ?? data.checkedAt)}`
            : undefined
        }
        actions={
          <UIButton icon={<UIIcon name="ReloadOutlined" />} onClick={() => void refetch()}>
            Refresh
          </UIButton>
        }
      />
      {isLoading ? (
        <UISkeleton active lines={5} />
      ) : error || !data ? (
        <UIAlert
          variant="error"
          message="Endpoint probes unavailable"
          description={error?.message}
          action={<UIButton onClick={() => void refetch()}>Retry</UIButton>}
        />
      ) : (
        <UIStack spacing={5} align="stretch">
          <Surface
            title="HTTPS Endpoints"
            subtitle={`${totalCount} configured`}
            noPadding
          >
            <UITable<EndpointSummary>
              ariaLabel="HTTPS endpoints"
              dataSource={data.endpoints}
              rowKey="endpointId"
              pagination={false}
              columns={[
                {
                  key: 'endpointId',
                  title: 'Endpoint',
                  render: (_, row) => (
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>
                        {row.label ?? row.endpointId}
                      </div>
                      {row.url.startsWith('http://') || row.url.startsWith('https://') ? (
                        <a
                          href={row.url}
                          target="_blank"
                          rel="noreferrer"
                          style={{
                            fontFamily: MONO_FONT,
                            fontSize: 11.5,
                            color: 'var(--text-tertiary)',
                            textDecoration: 'none',
                          }}
                        >
                          {row.url}
                        </a>
                      ) : (
                        <span
                          style={{
                            fontFamily: MONO_FONT,
                            fontSize: 11.5,
                            color: 'var(--text-tertiary)',
                          }}
                        >
                          {row.url}
                        </span>
                      )}
                    </div>
                  ),
                },
                {
                  key: 'status',
                  title: 'Status',
                  width: 120,
                  render: (_, row) => (
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        fontFamily: MONO_FONT,
                        fontSize: 12.5,
                        color: row.ok ? 'var(--text-secondary)' : 'var(--error)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      <StatusDot tone={row.ok ? 'ok' : 'error'} label={row.ok ? 'reachable' : 'error'} />
                      {row.statusCode !== undefined ? `HTTP ${row.statusCode}` : 'ERROR'}
                    </span>
                  ),
                },
                {
                  key: 'latencyMs',
                  title: 'Latency',
                  width: 96,
                  align: 'right',
                  render: (_, row) => (
                    <span style={{ fontVariantNumeric: 'tabular-nums', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      {row.latencyMs !== undefined ? `${row.latencyMs} ms` : '—'}
                    </span>
                  ),
                },
                {
                  key: 'tls',
                  title: 'TLS expiry',
                  width: 180,
                  render: (_, row) => {
                    if (row.tlsDaysRemaining !== undefined) {
                      const tone = tlsTone(row.tlsDaysRemaining);
                      return (
                        <span
                          style={{
                            fontSize: 12.5,
                            fontVariantNumeric: 'tabular-nums',
                            color: tone === 'error' ? 'var(--error)' : tone === 'warn' ? 'var(--warning)' : 'var(--text-secondary)',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {row.tlsDaysRemaining}d
                          {row.tlsNotAfter ? (
                            <span style={{ color: 'var(--text-tertiary)' }}> · {formatShortDate(row.tlsNotAfter)}</span>
                          ) : null}
                        </span>
                      );
                    }
                    return row.tlsError ? (
                      <span title={row.tlsError} style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                        unavailable
                      </span>
                    ) : (
                      <span style={{ color: 'var(--text-tertiary)' }}>—</span>
                    );
                  },
                },
                {
                  key: 'checkedAt',
                  title: 'Checked',
                  width: 110,
                  align: 'right',
                  dataIndex: 'checkedAt',
                  render: (val: unknown) => {
                    const iso = String(val);
                    return (
                      <span title={iso} style={{ fontSize: 12, color: 'var(--text-tertiary)', whiteSpace: 'nowrap' }}>
                        {formatRelativeTime(iso)}
                      </span>
                    );
                  },
                },
              ]}
            />
          </Surface>

          {hostCerts.length > 0 && (
            <Surface
              title="Host TLS Certificates"
              subtitle={`${hostCerts.length} discovered on hosts`}
              noPadding
            >
              <UITable<HostCertRow>
                ariaLabel="Host TLS certificates"
                dataSource={hostCerts}
                rowKey={(r) => `${r.hostId}:${r.name}`}
                pagination={false}
                columns={[
                  {
                    key: 'hostLabel',
                    title: 'Host',
                    width: 180,
                    render: (_, row) => (
                      <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                        {row.hostLabel}
                      </span>
                    ),
                  },
                  {
                    key: 'name',
                    title: 'Certificate',
                    dataIndex: 'name',
                    render: (val: unknown) => (
                      <span style={{ fontFamily: MONO_FONT, fontSize: 12.5, color: 'var(--text-primary)' }}>
                        {String(val)}
                      </span>
                    ),
                  },
                  {
                    key: 'notAfter',
                    title: 'Expires',
                    width: 150,
                    render: (_, row) => (
                      <span style={{ fontSize: 12.5, fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)' }}>
                        {formatShortDate(row.notAfter)}
                      </span>
                    ),
                  },
                  {
                    key: 'daysRemaining',
                    title: 'Days remaining',
                    width: 140,
                    align: 'right',
                    render: (_, row) => {
                      const tone = tlsTone(row.daysRemaining);
                      return (
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            fontSize: 12.5,
                            fontVariantNumeric: 'tabular-nums',
                            color: tone === 'error' ? 'var(--error)' : tone === 'warn' ? 'var(--warning)' : 'var(--text-secondary)',
                          }}
                        >
                          <StatusDot tone={tone} label={`${row.daysRemaining} days left`} />
                          {row.daysRemaining}d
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
