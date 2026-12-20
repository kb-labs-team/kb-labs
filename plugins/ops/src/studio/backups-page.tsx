import React from 'react';
import {
  UIAlert,
  UIButton,
  UICopyButton,
  UIEmptyState,
  UIIcon,
  UIPage,
  UIPageHeader,
  UIProgress,
  UISkeleton,
  UIStack,
  UITable,
  UITag,
  UIText,
  useData,
} from '@kb-labs/sdk/studio';
import {
  formatBytes,
  formatRelativeTime,
  formatShortDateTime,
  type BackupsPayload,
} from './types';
import {
  MONO_FONT,
  MetricBand,
  StatusDot,
  Surface,
  type StatusTone,
} from './ui-primitives';

export default function BackupsPage() {
  const { data, isLoading, error, refetch } = useData<BackupsPayload>('/v1/plugins/ops/backups', { retry: false });

  const bucketCount = data?.buckets.length ?? 0;
  const hostCount = data?.hosts.filter((h) => Boolean(h.backup)).length ?? 0;

  return (
    <UIPage width="full">
      <UIPageHeader
        title="Backups & S3"
        description={
          data ? `${bucketCount} bucket${bucketCount === 1 ? '' : 's'} · ${hostCount} backup service${hostCount === 1 ? '' : 's'}` : undefined
        }
        actions={
          <UIButton icon={<UIIcon name="ReloadOutlined" />} onClick={() => void refetch()}>
            Refresh
          </UIButton>
        }
      />
      {isLoading ? (
        <UISkeleton active lines={6} />
      ) : error || !data ? (
        <UIAlert
          variant="error"
          message="Backup data unavailable"
          description={error?.message}
          action={<UIButton onClick={() => void refetch()}>Retry</UIButton>}
        />
      ) : (
        <UIStack spacing={5} align="stretch">
          {data.buckets.length === 0 ? (
            <UIEmptyState title="No S3 buckets recorded" description="Configure ops.buckets and run kb ops collect --mode slow." />
          ) : (
            data.buckets.map((bucket) => {
              const tone: StatusTone =
                bucket.thresholdState === 'critical'
                  ? 'error'
                  : bucket.thresholdState === 'warn'
                    ? 'warn'
                    : 'ok';
              return (
                <Surface
                  key={bucket.bucketId}
                  title={
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      <span>{bucket.label ?? bucket.bucketId}</span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 400, color: tone === 'ok' ? 'var(--text-secondary)' : tone === 'error' ? 'var(--error)' : 'var(--warning)' }}>
                        <StatusDot tone={tone} label={bucket.thresholdState} />
                        {bucket.thresholdState}
                      </span>
                    </span>
                  }
                  extra={
                    <span title={bucket.collectedAt} style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                      Updated {formatRelativeTime(bucket.collectedAt)}
                    </span>
                  }
                >
                  <UIStack spacing={4} align="stretch">
                    <MetricBand
                      items={[
                        {
                          key: 'used',
                          label: 'Used storage',
                          value: formatBytes(bucket.usedBytes),
                          sub: bucket.quotaPct !== undefined ? `${bucket.quotaPct.toFixed(1)}% of quota` : undefined,
                          tone: bucket.thresholdState === 'critical' ? 'error' : bucket.thresholdState === 'warn' ? 'warn' : 'normal',
                        },
                        {
                          key: 'quota',
                          label: 'Quota',
                          value: bucket.quotaBytes ? formatBytes(bucket.quotaBytes) : '—',
                        },
                        {
                          key: 'objects',
                          label: 'Objects',
                          value: String(bucket.objectCount),
                        },
                        {
                          key: 'multipart',
                          label: 'Multipart',
                          value: String(bucket.multipartUploads),
                          sub: formatBytes(bucket.multipartBytes),
                          tone: bucket.multipartUploads > 0 ? 'warn' : 'normal',
                        },
                        {
                          key: 'versioning',
                          label: 'Versioning',
                          value: bucket.versioning,
                        },
                        {
                          key: 'forecast',
                          label: 'Days to quota',
                          value:
                            bucket.forecast?.daysToQuota !== null && bucket.forecast?.daysToQuota !== undefined
                              ? `~${bucket.forecast.daysToQuota}d`
                              : '—',
                          sub:
                            bucket.forecast?.mbPerDay !== undefined
                              ? `${bucket.forecast.mbPerDay} MB/day`
                              : 'Needs 2+ samples over 1h',
                        },
                      ]}
                    />
                    {bucket.quotaPct !== undefined && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <div style={{ flex: 1 }}>
                          <UIProgress
                            size="small"
                            showInfo={false}
                            style={{ margin: 0 }}
                            percent={Math.min(100, Math.round(bucket.quotaPct))}
                            status={bucket.thresholdState === 'critical' ? 'exception' : 'normal'}
                          />
                        </div>
                        <span style={{ fontSize: 12, fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)', flexShrink: 0 }}>
                          {bucket.quotaPct.toFixed(1)}%
                        </span>
                      </div>
                    )}
                  </UIStack>
                </Surface>
              );
            })
          )}

          {data.hosts.map((host) => {
            const backup = host.backup;
            const backupOk = !backup || backup.result === 'success' || backup.activeState === 'active';
            return (
              <Surface
                key={host.hostId}
                title={
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <span>{host.label ?? host.hostId}</span>
                    {backup && (
                      <span
                        style={{
                          fontFamily: MONO_FONT,
                          fontSize: 12,
                          fontWeight: 400,
                          color: 'var(--text-tertiary)',
                        }}
                      >
                        {backup.service}
                      </span>
                    )}
                  </span>
                }
                extra={
                  backup ? (
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 12,
                        color: backupOk ? 'var(--text-secondary)' : 'var(--error)',
                      }}
                    >
                      <StatusDot tone={backupOk ? 'ok' : 'error'} label={backup.result ?? backup.activeState} />
                      {backup.result ?? backup.activeState}
                    </span>
                  ) : undefined
                }
              >
                {!backup ? (
                  <UIText color="secondary">No backup systemd unit configured or collected yet.</UIText>
                ) : (
                  <UIStack spacing={4} align="stretch">
                    <MetricBand
                      items={[
                        {
                          key: 'state',
                          label: 'Service state',
                          value: backup.activeState,
                          sub: backup.subState,
                        },
                        {
                          key: 'result',
                          label: 'Last result',
                          value: backup.result ?? '—',
                          sub: backup.exitCode !== undefined ? `exit code ${backup.exitCode}` : undefined,
                          tone: backup.result && backup.result !== 'success' ? 'error' : 'normal',
                        },
                        {
                          key: 'start',
                          label: 'Last start',
                          value: backup.lastStartAt ? formatShortDateTime(backup.lastStartAt) : '—',
                          sub: backup.lastStartAt ? formatRelativeTime(backup.lastStartAt) : undefined,
                        },
                        {
                          key: 'exit',
                          label: 'Last exit',
                          value: backup.lastExitAt ? formatShortDateTime(backup.lastExitAt) : '—',
                          sub: backup.lastExitAt ? formatRelativeTime(backup.lastExitAt) : undefined,
                        },
                      ]}
                    />

                    {backup.resticSnapshots.length > 0 && (
                      <div style={{ borderTop: '1px solid var(--border-primary)', paddingTop: 14 }}>
                        <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)', marginBottom: 8 }}>
                          Restic snapshots ({backup.resticSnapshots.length})
                        </div>
                        <UITable
                          ariaLabel="Restic snapshots"
                          dataSource={backup.resticSnapshots}
                          rowKey="shortId"
                          pagination={backup.resticSnapshots.length > 10 ? { pageSize: 10 } : false}
                          columns={[
                            {
                              key: 'shortId',
                              title: 'Snapshot',
                              dataIndex: 'shortId',
                              width: 140,
                              render: (val: unknown) => (
                                <span style={{ fontFamily: MONO_FONT, fontSize: 12.5, color: 'var(--text-primary)' }}>
                                  {String(val)}
                                </span>
                              ),
                            },
                            {
                              key: 'time',
                              title: 'Created',
                              dataIndex: 'time',
                              render: (val: unknown) => {
                                const iso = String(val);
                                return (
                                  <span title={iso} style={{ fontSize: 12.5, fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)' }}>
                                    {formatShortDateTime(iso)}{' '}
                                    <span style={{ color: 'var(--text-tertiary)' }}>({formatRelativeTime(iso)})</span>
                                  </span>
                                );
                              },
                            },
                            {
                              key: 'tags',
                              title: 'Tags',
                              render: (_, row) =>
                                row.tags && row.tags.length > 0 ? (
                                  <span style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
                                    {row.tags.map((tag) => (
                                      <UITag key={tag}>{tag}</UITag>
                                    ))}
                                  </span>
                                ) : (
                                  <span style={{ color: 'var(--text-tertiary)' }}>—</span>
                                ),
                            },
                          ]}
                        />
                      </div>
                    )}

                    {backup.journalTail.length > 0 && (
                      <div style={{ borderTop: '1px solid var(--border-primary)', paddingTop: 14 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                          <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>
                            Recent journal output
                          </span>
                          <UICopyButton value={backup.journalTail.join('\n')} label="Copy" size="small" />
                        </div>
                        <pre
                          style={{
                            margin: 0,
                            padding: 12,
                            background: 'var(--bg-tertiary)',
                            border: '1px solid var(--border-primary)',
                            borderRadius: 6,
                            color: 'var(--text-primary)',
                            fontFamily: MONO_FONT,
                            fontSize: 12,
                            lineHeight: 1.55,
                            whiteSpace: 'pre-wrap',
                            overflowWrap: 'anywhere',
                            maxHeight: 260,
                            overflow: 'auto',
                          }}
                        >
                          {backup.journalTail.join('\n')}
                        </pre>
                      </div>
                    )}
                  </UIStack>
                )}
              </Surface>
            );
          })}
        </UIStack>
      )}
    </UIPage>
  );
}
