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
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import {
  formatBytes,
  formatDaysToQuota,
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
  const { t, locale } = usePluginI18n('@kb-labs/ops');
  const { data, isLoading, error, refetch } = useData<BackupsPayload>('/v1/plugins/ops/backups', { retry: false });

  const bucketCount = data?.buckets.length ?? 0;
  const hostCount = data?.hosts.filter((h) => Boolean(h.backup)).length ?? 0;

  return (
    <UIPage>
      <UIPageHeader
        title={t('backups.title', undefined, 'Backups & S3')}
        description={
          data
            ? t(
                'backups.summary',
                { buckets: bucketCount, hosts: hostCount },
                '{buckets, plural, one {# bucket} other {# buckets}} · {hosts, plural, one {# backup service} other {# backup services}}',
              )
            : undefined
        }
        actions={
          <UIButton icon={<UIIcon name="ReloadOutlined" />} onClick={() => void refetch()}>
            {t('common.refresh', undefined, 'Refresh')}
          </UIButton>
        }
      />
      {isLoading ? (
        <UISkeleton active lines={6} />
      ) : error || !data ? (
        <UIAlert
          variant="error"
          message={t('backups.unavailable', undefined, 'Backup data unavailable')}
          description={error?.message}
          action={<UIButton onClick={() => void refetch()}>{t('common.retry', undefined, 'Retry')}</UIButton>}
        />
      ) : (
        <UIStack spacing={5} align="stretch">
          {data.buckets.length === 0 ? (
            <UIEmptyState
              title={t('backups.emptyTitle', undefined, 'No S3 buckets recorded')}
              description={t('backups.emptyDescription', undefined, 'Configure ops.buckets and run kb ops run --mode slow.')}
            />
          ) : (
            data.buckets.map((bucket) => {
              const tone: StatusTone =
                bucket.thresholdState === 'critical'
                  ? 'error'
                  : bucket.thresholdState === 'warn'
                    ? 'warn'
                    : 'ok';
              const thresholdLabel = bucket.thresholdState === 'critical'
                ? t('severity.critical', undefined, 'critical')
                : bucket.thresholdState === 'warn'
                  ? t('status.warn', undefined, 'warn')
                  : t('status.ok', undefined, 'ok');
              return (
                <Surface
                  key={bucket.bucketId}
                  title={
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      <span>{bucket.label ?? bucket.bucketId}</span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 400, color: tone === 'ok' ? 'var(--text-secondary)' : tone === 'error' ? 'var(--error)' : 'var(--warning)' }}>
                        <StatusDot tone={tone} label={thresholdLabel} />
                        {thresholdLabel}
                      </span>
                    </span>
                  }
                  extra={
                    <span title={bucket.collectedAt} style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                      {t('common.updatedAt', { time: formatRelativeTime(bucket.collectedAt, t) }, 'Updated {time}')}
                    </span>
                  }
                >
                  <UIStack spacing={4} align="stretch">
                    <MetricBand
                      items={[
                        {
                          key: 'used',
                          label: t('backups.metric.usedStorage', undefined, 'Used storage'),
                          value: formatBytes(bucket.usedBytes),
                          sub: bucket.quotaPct !== undefined
                            ? t('backups.metric.pctOfQuota', { pct: bucket.quotaPct.toFixed(1) }, '{pct}% of quota')
                            : undefined,
                          tone: bucket.thresholdState === 'critical' ? 'error' : bucket.thresholdState === 'warn' ? 'warn' : 'normal',
                        },
                        {
                          key: 'quota',
                          label: t('backups.metric.quota', undefined, 'Quota'),
                          value: bucket.quotaBytes ? formatBytes(bucket.quotaBytes) : '—',
                        },
                        {
                          key: 'objects',
                          label: t('backups.metric.objects', undefined, 'Objects'),
                          value: String(bucket.objectCount),
                        },
                        {
                          key: 'multipart',
                          label: t('backups.metric.multipart', undefined, 'Multipart'),
                          value: String(bucket.multipartUploads),
                          sub: formatBytes(bucket.multipartBytes),
                          tone: bucket.multipartUploads > 0 ? 'warn' : 'normal',
                        },
                        {
                          key: 'versioning',
                          label: t('backups.metric.versioning', undefined, 'Versioning'),
                          value: bucket.versioning,
                        },
                        {
                          key: 'forecast',
                          label: t('backups.metric.daysToQuota', undefined, 'Days to quota'),
                          value: (() => {
                            const formatted = formatDaysToQuota(bucket.forecast?.daysToQuota, t);
                            return formatted ? formatted.value : '—';
                          })(),
                          sub: (() => {
                            const formatted = formatDaysToQuota(bucket.forecast?.daysToQuota, t);
                            if (formatted?.stable) {
                              return bucket.forecast?.mbPerDay !== undefined
                                ? `${t('common.stable', undefined, 'Stable')} · ${t('common.mbPerDay', { value: bucket.forecast.mbPerDay }, '{value} MB/day')}`
                                : t('common.stable', undefined, 'Stable');
                            }
                            return bucket.forecast?.mbPerDay !== undefined
                              ? t('common.mbPerDay', { value: bucket.forecast.mbPerDay }, '{value} MB/day')
                              : t('backups.metric.forecastNeedSamples', undefined, 'Needs 2+ samples over 1h');
                          })(),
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
                  <UIText color="secondary">{t('backups.noService', undefined, 'No backup systemd unit configured or collected yet.')}</UIText>
                ) : (
                  <UIStack spacing={4} align="stretch">
                    <MetricBand
                      items={[
                        {
                          key: 'state',
                          label: t('backups.metric.serviceState', undefined, 'Service state'),
                          value: backup.activeState,
                          sub: backup.subState,
                        },
                        {
                          key: 'result',
                          label: t('backups.metric.lastResult', undefined, 'Last result'),
                          value: backup.result ?? '—',
                          sub: backup.exitCode !== undefined
                            ? t('backups.metric.exitCode', { code: backup.exitCode }, 'exit code {code}')
                            : undefined,
                          tone: backup.result && backup.result !== 'success' ? 'error' : 'normal',
                        },
                        {
                          key: 'start',
                          label: t('backups.metric.lastStart', undefined, 'Last start'),
                          value: backup.lastStartAt ? formatShortDateTime(backup.lastStartAt, locale) : '—',
                          sub: backup.lastStartAt ? formatRelativeTime(backup.lastStartAt, t) : undefined,
                        },
                        {
                          key: 'exit',
                          label: t('backups.metric.lastExit', undefined, 'Last exit'),
                          value: backup.lastExitAt ? formatShortDateTime(backup.lastExitAt, locale) : '—',
                          sub: backup.lastExitAt ? formatRelativeTime(backup.lastExitAt, t) : undefined,
                        },
                      ]}
                    />

                    {backup.resticSnapshots.length > 0 && (
                      <div style={{ borderTop: '1px solid var(--border-primary)', paddingTop: 14 }}>
                        <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)', marginBottom: 8 }}>
                          {t('backups.resticSnapshots', { count: backup.resticSnapshots.length }, 'Restic snapshots ({count})')}
                        </div>
                        <UITable
                          ariaLabel={t('backups.resticAriaLabel', undefined, 'Restic snapshots')}
                          dataSource={backup.resticSnapshots}
                          rowKey="shortId"
                          tableLayout="fixed"
                          pagination={backup.resticSnapshots.length > 10 ? { pageSize: 10 } : false}
                          mobileCardRender={(row) => (
                            <div className="kb-ops-mobile-card">
                              <div className="kb-ops-mobile-card-row">
                                <span style={{ fontFamily: MONO_FONT, fontSize: 12.5, color: 'var(--text-primary)' }}>
                                  {row.shortId}
                                </span>
                                <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                                  {formatRelativeTime(row.time, t)}
                                </span>
                              </div>
                              <div className="kb-ops-mobile-card-meta">
                                <span>{formatShortDateTime(row.time, locale)}</span>
                                {row.tags && row.tags.length > 0 && row.tags.map((tag) => (
                                  <UITag key={tag}>{tag}</UITag>
                                ))}
                              </div>
                            </div>
                          )}
                          columns={[
                            {
                              key: 'shortId',
                              title: t('backups.colSnapshot', undefined, 'Snapshot'),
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
                              title: t('backups.colCreated', undefined, 'Created'),
                              dataIndex: 'time',
                              render: (val: unknown) => {
                                const iso = String(val);
                                return (
                                  <span title={iso} style={{ fontSize: 12.5, fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)' }}>
                                    {formatShortDateTime(iso, locale)}{' '}
                                    <span style={{ color: 'var(--text-tertiary)' }}>({formatRelativeTime(iso, t)})</span>
                                  </span>
                                );
                              },
                            },
                            {
                              key: 'tags',
                              title: t('backups.colTags', undefined, 'Tags'),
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
                            {t('backups.journalTitle', undefined, 'Recent journal output')}
                          </span>
                          <UICopyButton value={backup.journalTail.join('\n')} label={t('common.copy', undefined, 'Copy')} size="small" />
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
