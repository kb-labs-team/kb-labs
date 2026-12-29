import { useMemo, useState } from 'react';
import {
  UIAlert,
  UIButton,
  UIConfirmModal,
  UICopyButton,
  UIEmptyState,
  UIErrorState,
  UIField,
  UIIcon,
  UIInput,
  UIMetricStrip,
  UIModal,
  UIPage,
  UIPageHeader,
  UISkeletonCards,
  UIStack,
  UIStatusBadge,
  UITable,
  UIText,
  UITimestamp,
  useData,
  useMutateData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { PreviewTunnel, PreviewTunnelStatus } from '../../contracts/index.js';
import { isReservedPreviewPort } from '../../contracts/ports.js';
import type { PreviewTunnelView } from '../preview-page.js';

const PREVIEW_DEFAULT_TTL_MINUTES = 60;
const TUNNELS_ENDPOINT = '/v1/plugins/preview/tunnels';

function toPreviewTunnelView(tunnel: PreviewTunnel): PreviewTunnelView {
  return {
    id: tunnel.id,
    name: tunnel.name,
    url: tunnel.url,
    target: `${tunnel.targetHost}:${tunnel.targetPort}`,
    path: tunnel.path,
    status: tunnel.status,
    expiresAt: tunnel.expiresAt,
    ...(tunnel.stoppedAt ? { stoppedAt: tunnel.stoppedAt } : {}),
  };
}

interface ListPreviewsResponse {
  readonly tunnels: PreviewTunnel[];
}

interface StartPreviewBody {
  readonly port: number;
  readonly name?: string;
  readonly ttlMinutes: number;
}

const STATUS_BADGE_VARIANT: Record<PreviewTunnelStatus, 'success' | 'warning' | 'default'> = {
  active: 'success',
  expired: 'warning',
  stopped: 'default',
};

export default function PreviewPage() {
  const { t } = usePluginI18n('@kb-labs/preview');
  const [createOpen, setCreateOpen] = useState(false);
  const [portInput, setPortInput] = useState('3000');
  const [nameInput, setNameInput] = useState('');
  const [ttlInput, setTtlInput] = useState(String(PREVIEW_DEFAULT_TTL_MINUTES));
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [stopTarget, setStopTarget] = useState<PreviewTunnelView | null>(null);

  const tunnelsQuery = useData<ListPreviewsResponse>(TUNNELS_ENDPOINT, { retry: false });

  const startMutation = useMutateData<StartPreviewBody, { tunnel: PreviewTunnel }>(
    TUNNELS_ENDPOINT,
    'POST',
  );

  const stopMutation = useMutateData<{ tunnelId: string }, { tunnel: PreviewTunnel }>(
    (input) => `${TUNNELS_ENDPOINT}/${encodeURIComponent(input.tunnelId)}`,
    'DELETE',
  );

  const rows: PreviewTunnelView[] = useMemo(
    () => (tunnelsQuery.data?.tunnels ?? []).map(toPreviewTunnelView),
    [tunnelsQuery.data],
  );

  const summary = useMemo(() => {
    let active = 0;
    let expired = 0;
    let stopped = 0;
    for (const row of rows) {
      if (row.status === 'active') active += 1;
      else if (row.status === 'expired') expired += 1;
      else stopped += 1;
    }
    return { active, expired, stopped };
  }, [rows]);

  const openCreateModal = () => {
    setFormError(null);
    setCreateOpen(true);
  };

  const closeCreateModal = () => {
    if (startMutation.isLoading) return;
    setFormError(null);
    setCreateOpen(false);
  };

  const handleStart = async () => {
    setFormError(null);
    const port = Number(portInput.trim());
    const ttlMinutes = Number(ttlInput.trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setFormError(t('ui.invalidPort', undefined, 'Port must be an integer between 1 and 65535.'));
      return;
    }
    if (isReservedPreviewPort(port)) {
      setFormError(
        t(
          'ui.reservedPort',
          undefined,
          'This port is reserved for an internal platform or database service.',
        ),
      );
      return;
    }
    if (!Number.isInteger(ttlMinutes) || ttlMinutes < 5 || ttlMinutes > 1440) {
      setFormError(t('ui.invalidTtl', undefined, 'TTL must be between 5 and 1440 minutes.'));
      return;
    }
    const name = nameInput.trim();
    try {
      await startMutation.mutateAsync({
        port,
        ttlMinutes,
        ...(name ? { name } : {}),
      });
      setNameInput('');
      setCreateOpen(false);
      await tunnelsQuery.refetch();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleStop = async (tunnelId: string) => {
    setActionError(null);
    try {
      await stopMutation.mutateAsync({ tunnelId });
      setStopTarget(null);
      await tunnelsQuery.refetch();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <UIPage>
      <UIPageHeader
        title={t('ui.title', undefined, 'Preview')}
        description={t('ui.subtitle', undefined, 'Manage temporary HTTPS preview URLs for local project ports.')}
        actions={(
          <>
            <UIButton
              icon={<UIIcon name="refresh" size="sm" />}
              onClick={() => void tunnelsQuery.refetch()}
            >
              {t('ui.refresh', undefined, 'Refresh')}
            </UIButton>
            <UIButton
              variant="primary"
              icon={<UIIcon name="plus" size="sm" />}
              onClick={openCreateModal}
            >
              {t('ui.start', undefined, 'Start preview')}
            </UIButton>
          </>
        )}
      />

      <UIStack spacing={5} align="stretch">
        {actionError && <UIAlert variant="error" showIcon message={actionError} />}

        {tunnelsQuery.isLoading ? (
          <UISkeletonCards count={3} columns={3} avatar={false} lines={2} footer />
        ) : tunnelsQuery.error ? (
          <UIErrorState
            layout="panel"
            title={t('ui.errorTitle', undefined, 'Failed to load preview tunnels')}
            description={tunnelsQuery.error.message}
            showRetry
            retryText={t('ui.retry', undefined, 'Retry')}
            onRetry={() => void tunnelsQuery.refetch()}
          />
        ) : rows.length === 0 ? (
          <UIEmptyState
            title={t('ui.empty', undefined, 'No preview URLs yet')}
            description={t(
              'ui.emptyDescription',
              undefined,
              'Start a tunnel here or ask an Agent via MCP to expose a local dev server port.',
            )}
            action={(
              <UIButton variant="primary" onClick={openCreateModal}>
                {t('ui.start', undefined, 'Start preview')}
              </UIButton>
            )}
          />
        ) : (
          <>
            <UIMetricStrip
              metrics={[
                {
                  key: 'active',
                  label: t('ui.metrics.active', undefined, 'Active'),
                  value: summary.active,
                  tone: summary.active > 0 ? 'success' : 'muted',
                },
                {
                  key: 'expired',
                  label: t('ui.metrics.expired', undefined, 'Expired'),
                  value: summary.expired,
                  tone: summary.expired > 0 ? 'warning' : 'muted',
                },
                {
                  key: 'stopped',
                  label: t('ui.metrics.stopped', undefined, 'Stopped'),
                  value: summary.stopped,
                  tone: 'muted',
                },
              ]}
            />

            <UITable<PreviewTunnelView>
              ariaLabel={t('ui.activeUrls', undefined, 'Preview URLs')}
              dataSource={rows}
              rowKey="id"
              pagination={false}
              scroll={{ x: 'max-content' }}
              columns={[
                {
                  key: 'name',
                  title: t('ui.col.name', undefined, 'Name'),
                  render: (_, row) => (
                    <UIText variant="body-sm" weight="medium">{row.name}</UIText>
                  ),
                },
                {
                  key: 'url',
                  title: t('ui.col.url', undefined, 'Preview URL'),
                  render: (_, row) => (
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <a href={row.url} target="_blank" rel="noreferrer">
                        {row.url}
                      </a>
                      <UICopyButton value={row.url} size="small" />
                    </div>
                  ),
                },
                {
                  key: 'target',
                  title: t('ui.col.target', undefined, 'Local target'),
                  render: (_, row) => (
                    <UIText variant="code" color="secondary" tabular>{row.target}</UIText>
                  ),
                },
                {
                  key: 'status',
                  title: t('ui.col.status', undefined, 'Status'),
                  width: 140,
                  render: (_, row) => (
                    <UIStatusBadge
                      status={row.status}
                      variant={STATUS_BADGE_VARIANT[row.status]}
                      label={t(`ui.status.${row.status}`, undefined, row.status)}
                    />
                  ),
                },
                {
                  key: 'expiresAt',
                  title: t('ui.col.expiresAt', undefined, 'Expires'),
                  width: 140,
                  render: (_, row) => <UITimestamp value={row.expiresAt} mode="relative" />,
                },
                {
                  key: 'actions',
                  title: '',
                  align: 'right',
                  width: 120,
                  render: (_, row) =>
                    row.status === 'active' ? (
                      <UIButton
                        size="small"
                        danger
                        loading={stopMutation.isLoading && stopTarget?.id === row.id}
                        onClick={() => setStopTarget(row)}
                      >
                        {t('ui.stop', undefined, 'Stop')}
                      </UIButton>
                    ) : null,
                },
              ]}
              mobileCardRender={(row) => (
                <UIStack spacing={2} align="stretch">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <UIText variant="body-sm" weight="medium">{row.name}</UIText>
                    <UIStatusBadge
                      status={row.status}
                      variant={STATUS_BADGE_VARIANT[row.status]}
                      label={t(`ui.status.${row.status}`, undefined, row.status)}
                    />
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                    <a href={row.url} target="_blank" rel="noreferrer" style={{ overflowWrap: 'anywhere' }}>
                      {row.url}
                    </a>
                    <UICopyButton value={row.url} size="small" />
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <UIText variant="code" color="tertiary" tabular>{row.target}</UIText>
                    <UITimestamp value={row.expiresAt} mode="relative" />
                  </div>
                  {row.status === 'active' && (
                    <div>
                      <UIButton
                        size="small"
                        danger
                        loading={stopMutation.isLoading && stopTarget?.id === row.id}
                        onClick={() => setStopTarget(row)}
                      >
                        {t('ui.stop', undefined, 'Stop')}
                      </UIButton>
                    </div>
                  )}
                </UIStack>
              )}
            />
          </>
        )}
      </UIStack>

      <UIModal
        open={createOpen}
        title={t('ui.createModalTitle', undefined, 'Start preview tunnel')}
        onCancel={closeCreateModal}
        footer={(
          <>
            <UIButton disabled={startMutation.isLoading} onClick={closeCreateModal}>
              {t('ui.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton
              variant="primary"
              loading={startMutation.isLoading}
              onClick={() => void handleStart()}
            >
              {t('ui.createSubmit', undefined, 'Start preview')}
            </UIButton>
          </>
        )}
      >
        <UIStack spacing={4} align="stretch">
          <UIField
            label={t('ui.port', undefined, 'Port')}
            htmlFor="preview-port-input"
            hint={t('ui.portHint', undefined, 'Loopback port on the running project (1–65535).')}
            required
          >
            <UIInput
              id="preview-port-input"
              value={portInput}
              onChange={(value) => setPortInput(value)}
              placeholder="3000"
            />
          </UIField>
          <UIField
            label={t('ui.name', undefined, 'Name')}
            htmlFor="preview-name-input"
            hint={t('ui.nameHint', undefined, 'Optional short label shown in the URL list.')}
          >
            <UIInput
              id="preview-name-input"
              value={nameInput}
              onChange={(value) => setNameInput(value)}
              placeholder="web"
            />
          </UIField>
          <UIField
            label={t('ui.ttl', undefined, 'TTL (minutes)')}
            htmlFor="preview-ttl-input"
            hint={t('ui.ttlHint', undefined, 'Tunnel automatically expires after 5–1440 minutes.')}
            required
          >
            <UIInput
              id="preview-ttl-input"
              value={ttlInput}
              onChange={(value) => setTtlInput(value)}
              placeholder={String(PREVIEW_DEFAULT_TTL_MINUTES)}
            />
          </UIField>
          {formError && <UIAlert variant="error" showIcon message={formError} />}
        </UIStack>
      </UIModal>

      <UIConfirmModal
        open={stopTarget !== null}
        danger
        loading={stopMutation.isLoading}
        title={
          stopTarget
            ? t(
                'ui.stopConfirmTitle',
                { name: stopTarget.name },
                'Stop preview {name}?',
              )
            : ''
        }
        description={t(
          'ui.stopConfirmDescription',
          undefined,
          'The temporary URL will immediately stop serving traffic.',
        )}
        confirmLabel={t('ui.stop', undefined, 'Stop')}
        cancelLabel={t('ui.cancel', undefined, 'Cancel')}
        onCancel={() => setStopTarget(null)}
        onConfirm={() => {
          if (stopTarget) {
            void handleStop(stopTarget.id);
          }
        }}
      />
    </UIPage>
  );
}
