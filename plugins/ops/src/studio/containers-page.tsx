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
    <UIPage width="full">
      <UIPageHeader
        title="Containers"
        description={
          data
            ? `${summary.running} running · ${summary.unhealthy} unhealthy · ${summary.restarts} restarts · ${summary.rootless} rootless`
            : undefined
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
          message="Containers unavailable"
          description={error?.message}
          action={<UIButton onClick={() => void refetch()}>Retry</UIButton>}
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
                placeholder="Filter by name, image, or host…"
                prefix={<UIIcon name="SearchOutlined" style={{ color: 'var(--text-tertiary)' }} />}
                onChange={(val) => setSearch(val)}
              />
            </div>
            <UISegmented
              value={filterMode}
              onChange={(val) => setFilterMode(val as FilterMode)}
              options={[
                { label: `All (${summary.total})`, value: 'all' },
                { label: `Attention (${summary.unhealthy})`, value: 'attention' },
                { label: `Rootless (${summary.rootless})`, value: 'rootless' },
              ]}
            />
          </div>

          <Surface noPadding>
            <UITable<ContainerRow>
              ariaLabel="Docker containers"
              dataSource={filtered}
              rowKey={(r) => `${r.hostId}:${r.runtime}:${r.name}`}
              pagination={filtered.length > 20 ? { pageSize: 20 } : false}
              columns={[
                {
                  key: 'name',
                  title: 'Container',
                  render: (_, row) => (
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontFamily: MONO_FONT, fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>
                        {row.name}
                      </div>
                      <div
                        title={row.image}
                        style={{
                          fontFamily: MONO_FONT,
                          fontSize: 11.5,
                          color: 'var(--text-tertiary)',
                          maxWidth: 280,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {row.image}
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'hostId',
                  title: 'Host',
                  render: (_, row) => (
                    <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      {row.hostLabel ?? row.hostId}
                    </span>
                  ),
                },
                {
                  key: 'runtime',
                  title: 'Runtime',
                  width: 90,
                  dataIndex: 'runtime',
                  render: (val: unknown) => (
                    <span style={{ fontSize: 12, color: val === 'rootless' ? 'var(--text-secondary)' : 'var(--text-tertiary)' }}>
                      {String(val)}
                    </span>
                  ),
                },
                {
                  key: 'state',
                  title: 'Status',
                  width: 150,
                  render: (_, row) => {
                    const tone = containerTone(row);
                    const text = row.health !== 'none' ? `${row.state} · ${row.health}` : row.state;
                    return (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 12.5,
                          color: tone === 'error' ? 'var(--error)' : tone === 'warn' ? 'var(--warning)' : 'var(--text-secondary)',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        <StatusDot tone={tone} label={text} />
                        {text}
                      </span>
                    );
                  },
                },
                {
                  key: 'restartCount',
                  title: 'Restarts',
                  width: 84,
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
                  title: 'CPU',
                  width: 72,
                  align: 'right',
                  render: (_, row) => (
                    <span style={{ fontVariantNumeric: 'tabular-nums', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      {row.cpuPct !== undefined ? `${row.cpuPct}%` : '—'}
                    </span>
                  ),
                },
                {
                  key: 'mem',
                  title: 'Memory',
                  width: 96,
                  align: 'right',
                  render: (_, row) => (
                    <span style={{ fontVariantNumeric: 'tabular-nums', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      {row.memUsageBytes !== undefined ? formatBytes(row.memUsageBytes) : '—'}
                    </span>
                  ),
                },
                {
                  key: 'digest',
                  title: 'Digest',
                  width: 170,
                  render: (_, row) =>
                    row.imageDigest ? (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <span
                          title={row.imageDigest}
                          style={{ fontFamily: MONO_FONT, fontSize: 12, color: 'var(--text-tertiary)' }}
                        >
                          {row.imageDigest.slice(0, 14)}…
                        </span>
                        <UICopyButton
                          value={row.imageDigest}
                          size="small"
                          aria-label={`Copy digest for ${row.name}`}
                        />
                      </span>
                    ) : (
                      <span style={{ color: 'var(--text-tertiary)' }}>—</span>
                    ),
                },
                {
                  key: 'actions',
                  title: '',
                  width: 84,
                  align: 'right',
                  render: (_, row) => (
                    <UIButton
                      variant="link"
                      size="small"
                      icon={<UIIcon name="FileTextOutlined" />}
                      onClick={() => setSelected(row)}
                    >
                      Logs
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
        title={selected ? `${selected.name} · ${selected.hostLabel ?? selected.hostId}` : 'Container logs'}
        width={780}
        onClose={() => setSelected(null)}
      >
        <UIStack spacing={3} align="stretch">
          <UIFlex gap={2} align="center" justify="between" wrap="wrap">
            <div style={{ flex: 1, minWidth: 200 }}>
              <UIInput
                value={grep}
                allowClear
                placeholder="Filter log lines…"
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
              <UICopyButton value={logs.data?.raw ?? ''} label="Copy" size="small" />
              <UIButton
                size="small"
                icon={<UIIcon name="ReloadOutlined" />}
                onClick={() => void logs.refetch()}
              >
                Reload
              </UIButton>
            </UIFlex>
          </UIFlex>
          {logs.isLoading ? (
            <UISkeleton active lines={8} />
          ) : logs.error ? (
            <UIAlert variant="error" message="Failed to load logs" description={logs.error.message} />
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
              {logs.data?.raw || 'No matching log lines.'}
            </pre>
          )}
          {logs.data?.truncated && (
            <UIText size="xs" color="secondary">Output truncated to trailing lines.</UIText>
          )}
        </UIStack>
      </UIDrawer>
    </UIPage>
  );
}
