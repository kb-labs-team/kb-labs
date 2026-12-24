import React, { useMemo, useState } from 'react';
import {
  UIAlert,
  UIButton,
  UICopyButton,
  UIDrawer,
  UIFlex,
  UIIcon,
  UIInput,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISkeleton,
  UIStack,
  UITable,
  UIText,
  useData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import { formatBytes, type ContainerRow } from './types';
import { MONO_FONT, StatusDot, Surface, type StatusTone } from './ui-primitives';

interface ContainersPayload {
  containers: ContainerRow[];
  count: number;
}

interface LogsPayload {
  hostId: string;
  container: string;
  lines: string[];
  raw: string;
  truncated: boolean;
}

type FilterMode = 'all' | 'attention' | 'rootless';

function containerTone(row: ContainerRow): StatusTone {
  if (row.state !== 'running' || row.health === 'unhealthy') { return 'error'; }
  if (row.health === 'starting') { return 'warn'; }
  return 'ok';
}

export default function ContainersPage() {
  const { t } = usePluginI18n('@kb-labs/ops');
  const { data, isLoading, error, refetch } = useData<ContainersPayload>('/v1/plugins/ops/containers', { retry: false });
  const [selected, setSelected] = useState<ContainerRow | null>(null);
  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [grep, setGrep] = useState('');
  const [tail, setTail] = useState<'50' | '100' | '300'>('100');

  const logsUrl = selected
    ? `/v1/plugins/ops/containers/${encodeURIComponent(selected.name)}/logs?host=${encodeURIComponent(selected.hostId)}&tail=${encodeURIComponent(tail)}${grep ? `&grep=${encodeURIComponent(grep)}` : ''}`
    : null;

  const logs = useData<LogsPayload>(logsUrl ?? '/v1/plugins/ops/containers', {
    enabled: Boolean(logsUrl),
    retry: false,
  });

  const summary = useMemo(() => {
    const list = data?.containers ?? [];
    return {
      total: list.length,
      running: list.filter((c) => c.state === 'running').length,
      unhealthy: list.filter((c) => c.state !== 'running' || c.health === 'unhealthy').length,
      restarts: list.reduce((acc, c) => acc + c.restartCount, 0),
      rootless: list.filter((c) => c.runtime === 'rootless').length,
    };
  }, [data?.containers]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.containers ?? []).filter((row) => {
      if (filterMode === 'attention' && row.state === 'running' && row.health !== 'unhealthy') {
        return false;
      }
      if (filterMode === 'rootless' && row.runtime !== 'rootless') {
        return false;
      }
      if (!q) { return true; }
      return (
        row.name.toLowerCase().includes(q) ||
        row.image.toLowerCase().includes(q) ||
        row.hostId.toLowerCase().includes(q) ||
        (row.hostLabel ?? '').toLowerCase().includes(q)
      );
    });
  }, [data?.containers, filterMode, search]);

  return (
    <UIPage>
      <UIPageHeader
        title={t('containers.title', undefined, 'Containers')}
        description={
          data
            ? t(
                'containers.summary',
                {
                  running: summary.running,
                  unhealthy: summary.unhealthy,
                  restarts: summary.restarts,
                  rootless: summary.rootless,
                },
                '{running} running · {unhealthy} unhealthy · {restarts, plural, one {# restart} other {# restarts}} · {rootless} rootless',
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
          message={t('containers.unavailable', undefined, 'Containers unavailable')}
          description={error?.message}
          action={<UIButton onClick={() => void refetch()}>{t('common.retry', undefined, 'Retry')}</UIButton>}
        />
      ) : (
        <UIStack spacing={4} align="stretch">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ width: 280, maxWidth: '100%' }}>
              <UIInput
                value={search}
                allowClear
                placeholder={t('containers.searchPlaceholder', undefined, 'Filter by name, image, or host…')}
                prefix={<UIIcon name="SearchOutlined" style={{ color: 'var(--text-tertiary)' }} />}
                onChange={(val) => setSearch(val)}
              />
            </div>
            <UISegmented
              value={filterMode}
              onChange={(val) => setFilterMode(val as FilterMode)}
              options={[
                { label: t('containers.filterAll', { count: summary.total }, 'All ({count})'), value: 'all' },
                { label: t('containers.filterAttention', { count: summary.unhealthy }, 'Attention ({count})'), value: 'attention' },
                { label: t('containers.filterRootless', { count: summary.rootless }, 'Rootless ({count})'), value: 'rootless' },
              ]}
            />
          </div>

          <Surface noPadding>
            <UITable<ContainerRow>
              ariaLabel={t('containers.tableAriaLabel', undefined, 'Docker containers')}
              dataSource={filtered}
              rowKey={(r) => `${r.hostId}:${r.runtime}:${r.name}`}
              tableLayout="fixed"
              pagination={filtered.length > 20 ? { pageSize: 20 } : false}
              mobileCardRender={(row) => {
                const tone = containerTone(row);
                const statusText = row.health !== 'none' ? `${row.state} · ${row.health}` : row.state;
                return (
                  <div className="kb-ops-mobile-card">
                    <div className="kb-ops-mobile-card-row">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <StatusDot tone={tone} label={statusText} />
                        <span className="kb-ops-table-ellipsis" style={{ fontFamily: MONO_FONT, fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>
                          {row.name}
                        </span>
                      </div>
                      <UIButton
                        variant="link"
                        size="small"
                        icon={<UIIcon name="FileTextOutlined" />}
                        onClick={() => setSelected(row)}
                      >
                        {t('containers.logsButton', undefined, 'Logs')}
                      </UIButton>
                    </div>
                    <div className="kb-ops-table-ellipsis" style={{ fontFamily: MONO_FONT, fontSize: 11.5, color: 'var(--text-tertiary)' }} title={row.image}>
                      {row.image}
                    </div>
                    <div className="kb-ops-mobile-card-meta">
                      <span>{row.hostLabel ?? row.hostId}</span>
                      {row.runtime === 'rootless' && <span>rootless</span>}
                      <span style={{ color: tone === 'error' ? 'var(--error)' : tone === 'warn' ? 'var(--warning)' : 'var(--text-secondary)' }}>
                        {statusText}
                      </span>
                      <span>CPU: {row.cpuPct !== undefined ? `${row.cpuPct}%` : '—'}</span>
                      <span>Mem: {row.memUsageBytes !== undefined ? formatBytes(row.memUsageBytes) : '—'}</span>
                      {row.restartCount > 0 && (
                        <span style={{ color: 'var(--warning)' }}>
                          {t('overview.metric.restarts', { count: row.restartCount }, '{count, plural, one {# restart} other {# restarts}}')}
                        </span>
                      )}
                    </div>
                  </div>
                );
              }}
              columns={[
                {
                  key: 'name',
                  title: t('containers.colContainer', undefined, 'Container'),
                  ellipsis: true,
                  render: (_, row) => (
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <span className="kb-ops-table-ellipsis" style={{ fontFamily: MONO_FONT, fontSize: 12.5, fontWeight: 500, color: 'var(--text-primary)' }} title={row.name}>
                          {row.name}
                        </span>
                        {row.runtime === 'rootless' && (
                          <span style={{ fontSize: 10.5, color: 'var(--text-tertiary)', flexShrink: 0 }}>
                            rootless
                          </span>
                        )}
                      </div>
                      <div
                        title={row.image}
                        className="kb-ops-table-ellipsis"
                        style={{
                          fontFamily: MONO_FONT,
                          fontSize: 11.5,
                          color: 'var(--text-tertiary)',
                        }}
                      >
                        {row.image}
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'hostId',
                  title: t('containers.colHost', undefined, 'Host'),
                  width: 96,
                  responsive: ['lg'],
                  ellipsis: true,
                  render: (_, row) => (
                    <span className="kb-ops-table-ellipsis" style={{ fontSize: 12.5, color: 'var(--text-secondary)' }} title={row.hostLabel ?? row.hostId}>
                      {row.hostLabel ?? row.hostId}
                    </span>
                  ),
                },
                {
                  key: 'runtime',
                  title: t('containers.colRuntime', undefined, 'Runtime'),
                  width: 78,
                  responsive: ['xxl'],
                  dataIndex: 'runtime',
                  render: (val: unknown) => (
                    <span style={{ fontSize: 12, color: val === 'rootless' ? 'var(--text-secondary)' : 'var(--text-tertiary)' }}>
                      {String(val)}
                    </span>
                  ),
                },
                {
                  key: 'state',
                  title: t('containers.colStatus', undefined, 'Status'),
                  width: 128,
                  render: (_, row) => {
                    const tone = containerTone(row);
                    const text = row.health !== 'none' ? `${row.state} · ${row.health}` : row.state;
                    return (
                      <span
                        title={text}
                        className="kb-ops-table-ellipsis"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          maxWidth: '100%',
                          fontSize: 12,
                          color: tone === 'error' ? 'var(--error)' : tone === 'warn' ? 'var(--warning)' : 'var(--text-secondary)',
                        }}
                      >
                        <StatusDot tone={tone} label={text} />
                        <span className="kb-ops-table-ellipsis">{text}</span>
                      </span>
                    );
                  },
                },
                {
                  key: 'restartCount',
                  title: t('containers.colRestarts', undefined, 'Restarts'),
                  width: 74,
                  responsive: ['md'],
                  dataIndex: 'restartCount',
                  align: 'right',
                  render: (val: unknown) => {
                    const n = Number(val ?? 0);
                    return (
                      <span
                        style={{
                          fontVariantNumeric: 'tabular-nums',
                          fontSize: 12.5,
                          color: n > 0 ? 'var(--warning)' : 'var(--text-tertiary)',
                        }}
                      >
                        {n}
                      </span>
                    );
                  },
                },
                {
                  key: 'cpuPct',
                  title: t('containers.colCpu', undefined, 'CPU'),
                  width: 60,
                  align: 'right',
                  render: (_, row) => (
                    <span style={{ fontVariantNumeric: 'tabular-nums', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      {row.cpuPct !== undefined ? `${row.cpuPct}%` : '—'}
                    </span>
                  ),
                },
                {
                  key: 'mem',
                  title: t('containers.colMemory', undefined, 'Memory'),
                  width: 86,
                  align: 'right',
                  render: (_, row) => (
                    <span style={{ fontVariantNumeric: 'tabular-nums', fontSize: 12.5, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                      {row.memUsageBytes !== undefined ? formatBytes(row.memUsageBytes) : '—'}
                    </span>
                  ),
                },
                {
                  key: 'digest',
                  title: t('containers.colDigest', undefined, 'Digest'),
                  width: 132,
                  responsive: ['xxl'],
                  render: (_, row) =>
                    row.imageDigest ? (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <span
                          title={row.imageDigest}
                          style={{ fontFamily: MONO_FONT, fontSize: 12, color: 'var(--text-tertiary)' }}
                        >
                          {row.imageDigest.slice(0, 11)}…
                        </span>
                        <UICopyButton
                          value={row.imageDigest}
                          size="small"
                          aria-label={t('containers.copyDigestAria', { name: row.name }, 'Copy digest for {name}')}
                        />
                      </span>
                    ) : (
                      <span style={{ color: 'var(--text-tertiary)' }}>—</span>
                    ),
                },
                {
                  key: 'actions',
                  title: '',
                  width: 78,
                  align: 'right',
                  render: (_, row) => (
                    <UIButton
                      variant="link"
                      size="small"
                      style={{ paddingInline: 0 }}
                      icon={<UIIcon name="FileTextOutlined" />}
                      onClick={() => setSelected(row)}
                    >
                      {t('containers.logsButton', undefined, 'Logs')}
                    </UIButton>
                  ),
                },
              ]}
            />
          </Surface>
        </UIStack>
      )}

      <UIDrawer
        open={Boolean(selected)}
        title={selected ? `${selected.name} · ${selected.hostLabel ?? selected.hostId}` : t('containers.logsDrawerTitle', undefined, 'Container logs')}
        width={780}
        onClose={() => setSelected(null)}
      >
        <UIStack spacing={3} align="stretch">
          {selected?.imageDigest && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-tertiary)', flexWrap: 'wrap' }}>
              <span>{t('containers.digestLabel', undefined, 'Digest')}:</span>
              <span style={{ fontFamily: MONO_FONT, overflowWrap: 'anywhere' }}>{selected.imageDigest}</span>
              <UICopyButton
                value={selected.imageDigest}
                size="small"
                aria-label={t('containers.copyDigestAria', { name: selected.name }, 'Copy digest for {name}')}
              />
            </div>
          )}
          <UIFlex gap={2} align="center" justify="between" wrap="wrap">
            <div style={{ flex: 1, minWidth: 200 }}>
              <UIInput
                value={grep}
                allowClear
                placeholder={t('containers.logsFilterPlaceholder', undefined, 'Filter log lines…')}
                prefix={<UIIcon name="SearchOutlined" style={{ color: 'var(--text-tertiary)' }} />}
                onChange={(val) => setGrep(val)}
              />
            </div>
            <UIFlex gap={2} align="center">
              <UISegmented
                size="small"
                value={tail}
                onChange={(val) => setTail(val as '50' | '100' | '300')}
                options={[
                  { label: '50', value: '50' },
                  { label: '100', value: '100' },
                  { label: '300', value: '300' },
                ]}
              />
              <UICopyButton value={logs.data?.raw ?? ''} label={t('common.copy', undefined, 'Copy')} size="small" />
              <UIButton
                size="small"
                icon={<UIIcon name="ReloadOutlined" />}
                onClick={() => void logs.refetch()}
              >
                {t('common.reload', undefined, 'Reload')}
              </UIButton>
            </UIFlex>
          </UIFlex>
          {logs.isLoading ? (
            <UISkeleton active lines={8} />
          ) : logs.error ? (
            <UIAlert
              variant="error"
              message={t('containers.logsLoadError', undefined, 'Failed to load logs')}
              description={logs.error.message}
            />
          ) : (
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
                maxHeight: 'calc(100vh - 180px)',
                overflow: 'auto',
              }}
            >
              {logs.data?.raw || t('containers.logsEmpty', undefined, 'No matching log lines.')}
            </pre>
          )}
          {logs.data?.truncated && (
            <UIText size="xs" color="secondary">{t('containers.logsTruncated', undefined, 'Output truncated to trailing lines.')}</UIText>
          )}
        </UIStack>
      </UIDrawer>
    </UIPage>
  );
}
