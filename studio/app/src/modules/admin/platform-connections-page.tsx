import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UIConfirmModal,
  UICopyButton,
  UIDrawer,
  UIEmptyState,
  UIField,
  UIIcon,
  UIInput,
  UIPage,
  UIPageHeader,
  UISelect,
  UISkeletonList,
  UISkeletonTable,
  UIStatusMark,
  UITabs,
  UITag,
} from '@kb-labs/studio-ui-kit';
import { useFormatters, useLocale } from '@kb-labs/studio-hooks';
import { authClient } from '@/auth/shared-client';
import styles from './platform-connections-page.module.css';

type ConnectionProvider = 'github' | 'argocd' | 'sentry' | 'custom';

type ConnectionAuth =
  | { type: 'hmac'; header: string; prefix?: string }
  | { type: 'secret'; header: string }
  | { type: 'custom'; validator: string };

interface ConnectionBindings {
  installationId?: string;
  repositoryIds?: string[];
}

export interface RedactedConnection {
  connectionId: string;
  tenantId: string;
  provider: string;
  enabled: boolean;
  auth: ConnectionAuth;
  hasSecret: boolean;
  hasPreviousSecret: boolean;
  previousExpiresAt?: number;
  webhookUrl?: string;
  lastDeliveryAt?: number;
  sourceBindings?: ConnectionBindings;
  createdAt: number;
  updatedAt: number;
}

export interface ConnectionDelivery {
  deliveryId: string;
  eventId: string;
  subscriptionId?: string;
  status: string;
  reason?: string;
  attempts?: number;
  createdAt: number;
  updatedAt?: number;
}

interface RevealedSecretState {
  connectionId: string;
  provider: string;
  webhookUrl: string;
  secret: string;
  isRotation: boolean;
  previousExpiresAt?: number;
}

interface ProviderPreset {
  id: ConnectionProvider;
  label: string;
  auth: ConnectionAuth;
  descriptionEn: string;
  descriptionRu: string;
  icon: React.ReactNode;
}

const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'github',
    label: 'GitHub',
    auth: { type: 'hmac', header: 'X-Hub-Signature-256', prefix: 'sha256=' },
    descriptionEn: 'CI runs, pull requests, and repository events.',
    descriptionRu: 'Запуски CI, pull request и события репозитория.',
    icon: <UIIcon name="git-branch" size="base" />,
  },
  {
    id: 'argocd',
    label: 'ArgoCD',
    auth: { type: 'secret', header: 'X-Argo-Webhook-Secret' },
    descriptionEn: 'Sync failures, health changes, and rollouts.',
    descriptionRu: 'Сбои синхронизации, статусы и выкладки.',
    icon: <UIIcon name="refresh" size="base" />,
  },
  {
    id: 'sentry',
    label: 'Sentry',
    auth: { type: 'hmac', header: 'Sentry-Hook-Signature' },
    descriptionEn: 'Error spikes and production issue alerts.',
    descriptionRu: 'Всплески ошибок и алерты из продакшена.',
    icon: <UIIcon name="shield-alert" size="base" />,
  },
  {
    id: 'custom',
    label: 'Custom Webhook',
    auth: { type: 'hmac', header: 'X-Webhook-Signature' },
    descriptionEn: 'Signed JSON webhooks from any external tool.',
    descriptionRu: 'Подписанные JSON-вебхуки из любого сервиса.',
    icon: <UIIcon name="webhook" size="base" />,
  },
];

function presetById(id: string): ProviderPreset {
  return PROVIDER_PRESETS.find((preset) => preset.id === id) ?? PROVIDER_PRESETS[3]!;
}

function defaultWebhookUrl(connectionId: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/webhooks/v1/${encodeURIComponent(connectionId)}`;
}

function readApiError(err: unknown, fallback: string): string {
  const body = (err as { body?: { error?: string | { message?: string } } } | undefined)?.body;
  if (typeof body?.error === 'string' && body.error.trim().length > 0) {
    return body.error;
  }
  if (
    body?.error &&
    typeof body.error === 'object' &&
    typeof body.error.message === 'string' &&
    body.error.message.trim().length > 0
  ) {
    return body.error.message;
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return fallback;
}

type TranslateFn = (key: string, params?: Record<string, string | number>, fallback?: string) => string;

function connectionStatus(
  connection: RedactedConnection,
  t: TranslateFn,
): { tone: 'success' | 'warning' | 'info' | 'default'; label: string } {
  if (!connection.enabled) {
    return { tone: 'default', label: t('admin.connections.statusPaused', undefined, 'Paused') };
  }
  const rotationActive =
    connection.hasPreviousSecret &&
    (connection.previousExpiresAt === undefined || connection.previousExpiresAt > Date.now());
  if (rotationActive) {
    return { tone: 'warning', label: t('admin.connections.statusRotationActive', undefined, 'Rotation active') };
  }
  const hasBinding =
    Boolean(connection.sourceBindings?.installationId) ||
    Boolean(connection.sourceBindings?.repositoryIds?.length) ||
    Boolean(connection.lastDeliveryAt);
  if (hasBinding) {
    return { tone: 'success', label: t('admin.connections.statusConnected', undefined, 'Connected') };
  }
  return { tone: 'info', label: t('admin.connections.statusWaitingPing', undefined, 'Waiting for ping…') };
}

function deliveryStatusDisplay(
  delivery: ConnectionDelivery,
  t: TranslateFn,
): { variant: 'success' | 'warning' | 'error' | 'info' | 'default'; label: string; reason: string } {
  const status = delivery.status.toLowerCase();
  const reasonRaw = (delivery.reason ?? '').toLowerCase();

  if (reasonRaw.includes('rate_limit') || status === 'rate_limited') {
    return {
      variant: 'warning',
      label: t('admin.connections.deliveryRateLimitedLabel', undefined, 'Rate limited'),
      reason: t('admin.connections.deliveryRateLimitedReason', undefined, 'Too many requests in a short window. Check sender frequency.'),
    };
  }
  if (reasonRaw.includes('signature') || reasonRaw.includes('auth') || status === 'rejected' || status === 'invalid_signature') {
    return {
      variant: 'error',
      label: t('admin.connections.deliveryInvalidSigLabel', undefined, 'Invalid signature'),
      reason: t('admin.connections.deliveryInvalidSigReason', undefined, 'The request signature did not match the active or grace-period secret.'),
    };
  }
  if (status === 'suppressed' || status === 'filtered') {
    return {
      variant: 'default',
      label: t('admin.connections.deliveryFilteredLabel', undefined, 'Filtered'),
      reason: t('admin.connections.deliveryFilteredReason', undefined, 'Event was accepted but did not match active trigger filters.'),
    };
  }
  if (status === 'admitted' || status === 'delivered') {
    return {
      variant: 'success',
      label: t('admin.connections.deliveryDeliveredLabel', undefined, 'Delivered'),
      reason: t('admin.connections.deliveryDeliveredReason', undefined, 'Event verified and handed off for execution.'),
    };
  }
  if (status === 'retry') {
    return {
      variant: 'warning',
      label: t('admin.connections.deliveryRetryingLabel', undefined, 'Retrying'),
      reason: t('admin.connections.deliveryRetryingReason', undefined, 'Delivery is temporarily delayed and will retry automatically.'),
    };
  }
  if (status === 'dead_letter' || status === 'expired') {
    return {
      variant: 'error',
      label: t('admin.connections.deliveryFailedLabel', undefined, 'Failed'),
      reason: t('admin.connections.deliveryFailedReason', undefined, 'Event could not be processed within the delivery window.'),
    };
  }
  return {
    variant: 'info',
    label: t('admin.connections.deliveryQueuedLabel', undefined, 'Queued'),
    reason: t('admin.connections.deliveryQueuedReason', undefined, 'Waiting to be matched and started.'),
  };
}

export function PlatformConnectionsPage() {
  const { locale, t } = useLocale();
  const ru = locale === 'ru';
  const { formatDate } = useFormatters();

  const [connections, setConnections] = React.useState<RedactedConnection[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [activeTab, setActiveTab] = React.useState<'connections' | 'deliveries'>('connections');

  const [selectedConnectionId, setSelectedConnectionId] = React.useState<string | undefined>();
  const [deliveries, setDeliveries] = React.useState<ConnectionDelivery[]>([]);
  const [deliveriesLoading, setDeliveriesLoading] = React.useState(false);

  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [provider, setProvider] = React.useState<ConnectionProvider>('github');
  const [connectionIdInput, setConnectionIdInput] = React.useState('');
  const [repoBindingInput, setRepoBindingInput] = React.useState('');
  const [creating, setCreating] = React.useState(false);
  const [drawerError, setDrawerError] = React.useState<string | null>(null);

  const [revealedSecret, setRevealedSecret] = React.useState<RevealedSecretState | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [rotateTarget, setRotateTarget] = React.useState<RedactedConnection | null>(null);

  const loadConnections = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await authClient.fetch<{ connections?: RedactedConnection[] }>('/v1/connections');
      const list = response.connections ?? [];
      setConnections(list);
      setSelectedConnectionId((prev) => {
        if (prev && list.some((item) => item.connectionId === prev)) {
          return prev;
        }
        return list[0]?.connectionId;
      });
    } catch (err) {
      setError(
        readApiError(
          err,
          t('admin.connections.loadError', undefined, 'Could not load connections.'),
        ),
      );
    } finally {
      setLoading(false);
    }
  }, [t]);

  React.useEffect(() => {
    void loadConnections();
  }, [loadConnections]);

  const loadDeliveries = React.useCallback(
    async (connId: string | undefined) => {
      if (!connId) {
        setDeliveries([]);
        return;
      }
      setDeliveriesLoading(true);
      try {
        const response = await authClient.fetch<{ deliveries?: ConnectionDelivery[] }>(
          `/v1/connections/${encodeURIComponent(connId)}/deliveries?limit=50`,
        );
        setDeliveries(response.deliveries ?? []);
      } catch (err) {
        setError(
          readApiError(
            err,
            t('admin.connections.loadDeliveriesError', undefined, 'Could not load deliveries.'),
          ),
        );
      } finally {
        setDeliveriesLoading(false);
      }
    },
    [t],
  );

  React.useEffect(() => {
    if (activeTab === 'deliveries' && selectedConnectionId) {
      void loadDeliveries(selectedConnectionId);
    }
  }, [activeTab, selectedConnectionId, loadDeliveries]);

  const openCreateDrawer = (preset: ConnectionProvider) => {
    setProvider(preset);
    setConnectionIdInput('');
    setRepoBindingInput('');
    setDrawerError(null);
    setDrawerOpen(true);
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    setCreating(true);
    setDrawerError(null);
    try {
      const preset = presetById(provider);
      const repoIds = repoBindingInput
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      const payload = {
        provider,
        auth: preset.auth,
        enabled: true,
        ...(connectionIdInput.trim() ? { connectionId: connectionIdInput.trim() } : {}),
        ...(repoIds.length > 0 ? { sourceBindings: { repositoryIds: repoIds } } : {}),
      };
      const result = await authClient.fetch<{
        connection: RedactedConnection;
        webhookUrl?: string;
        secret: string;
      }>('/v1/connections', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const created = result.connection;
      setConnections((prev) => [created, ...prev.filter((item) => item.connectionId !== created.connectionId)]);
      setSelectedConnectionId(created.connectionId);
      setRevealedSecret({
        connectionId: created.connectionId,
        provider: created.provider,
        webhookUrl: result.webhookUrl || defaultWebhookUrl(created.connectionId),
        secret: result.secret,
        isRotation: false,
      });
      setDrawerOpen(false);
    } catch (err) {
      setDrawerError(
        readApiError(
          err,
          t('admin.connections.createError', undefined, 'Could not create connection.'),
        ),
      );
    } finally {
      setCreating(false);
    }
  };

  const handleRotateSecret = async (connection: RedactedConnection) => {
    setBusyId(connection.connectionId);
    setError(null);
    try {
      const result = await authClient.fetch<{
        connection: RedactedConnection;
        webhookUrl?: string;
        secret: string;
        previousExpiresAt?: number;
      }>(`/v1/connections/${encodeURIComponent(connection.connectionId)}/rotate`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      const updated = result.connection;
      const resolvedWebhookUrl =
        result.webhookUrl ?? updated.webhookUrl ?? defaultWebhookUrl(updated.connectionId);
      setConnections((prev) =>
        prev.map((item) => (item.connectionId === updated.connectionId ? updated : item)),
      );
      setRevealedSecret({
        connectionId: updated.connectionId,
        provider: updated.provider,
        webhookUrl: resolvedWebhookUrl,
        secret: result.secret,
        isRotation: true,
        previousExpiresAt: result.previousExpiresAt ?? updated.previousExpiresAt,
      });
    } catch (err) {
      setError(
        readApiError(
          err,
          t('admin.connections.rotateError', undefined, 'Could not rotate secret.'),
        ),
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleEnabled = async (connection: RedactedConnection) => {
    setBusyId(connection.connectionId);
    setError(null);
    try {
      const result = await authClient.fetch<{ connection: RedactedConnection }>(
        `/v1/connections/${encodeURIComponent(connection.connectionId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ enabled: !connection.enabled }),
        },
      );
      const updated = result.connection ?? { ...connection, enabled: !connection.enabled };
      setConnections((prev) =>
        prev.map((item) => (item.connectionId === updated.connectionId ? updated : item)),
      );
    } catch (err) {
      setError(
        readApiError(
          err,
          t('admin.connections.toggleError', undefined, 'Could not update connection status.'),
        ),
      );
    } finally {
      setBusyId(null);
    }
  };

  const formatTimestamp = (value?: number) => {
    if (!value) {
      return '—';
    }
    return formatDate(new Date(value).toISOString(), { dateStyle: 'short', timeStyle: 'short' });
  };

  const revealedBanner = revealedSecret ? (
    <div className={styles.secretPanel} data-testid="revealed-secret-panel">
      <UIAlert
        variant={revealedSecret.isRotation ? 'warning' : 'success'}
        showIcon
        closable
        onClose={() => setRevealedSecret(null)}
        title={
          revealedSecret.isRotation
            ? t('admin.connections.secretRotatedTitle', undefined, 'Signing secret rotated')
            : t('admin.connections.createdTitle', undefined, 'Connection created')
        }
        message={
          revealedSecret.isRotation
            ? revealedSecret.previousExpiresAt
              ? t(
                  'admin.connections.secretRotatedUntil',
                  { until: formatTimestamp(revealedSecret.previousExpiresAt) },
                  `Copy the new signing secret now — it is shown only once. The previous secret stays valid until ${formatTimestamp(revealedSecret.previousExpiresAt)} so incoming events keep working during rollover.`,
                )
              : t(
                  'admin.connections.secretRotatedGrace',
                  undefined,
                  'Copy the new signing secret now — it is shown only once. The previous secret stays valid during the grace period so incoming events keep working during rollover.',
                )
            : t(
                'admin.connections.createdMessage',
                undefined,
                'This signing secret is shown only once. Copy both the webhook URL and secret into your provider settings.',
              )
        }
      />
      <div className={styles.panel}>
        <div className={styles.row}>
          <div className={styles.rowMain}>
            <div className={styles.sectionTitle}>{t('admin.connections.webhookUrl', undefined, 'Webhook URL')}</div>
            <div className={styles.copyRow}>
              <span className={styles.copyValue}>{revealedSecret.webhookUrl}</span>
              <UICopyButton
                value={revealedSecret.webhookUrl}
                label={t('admin.connections.copy', undefined, 'Copy')}
                copiedLabel={t('admin.connections.copied', undefined, 'Copied')}
              />
            </div>
          </div>
        </div>
        <div className={styles.row}>
          <div className={styles.rowMain}>
            <div className={styles.sectionTitle}>{t('admin.connections.signingSecret', undefined, 'Signing secret')}</div>
            <div className={styles.copyRow}>
              <span className={styles.copyValue}>{revealedSecret.secret}</span>
              <UICopyButton
                value={revealedSecret.secret}
                label={t('admin.connections.copy', undefined, 'Copy')}
                copiedLabel={t('admin.connections.copied', undefined, 'Copied')}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  ) : null;

  const connectionsTabContent = (
    <div className={styles.tabBody}>
      {revealedBanner}

      {loading ? (
        <UISkeletonList
          rows={3}
          avatar="square"
          trailing="badge"
          label={t('admin.connections.loading', undefined, 'Loading connections…')}
        />
      ) : connections.length === 0 ? (
        <>
          <section className={styles.presetSection} aria-label={t('admin.connections.presetsAria', undefined, 'Provider presets')}>
            <h2 className={styles.sectionTitle}>{t('admin.connections.presetsHeading', undefined, 'Provider presets')}</h2>
            <div className={styles.presetGrid}>
              {PROVIDER_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={styles.presetCard}
                  onClick={() => openCreateDrawer(preset.id)}
                >
                  <span className={styles.presetCardHeader}>
                    {preset.icon}
                    <span>{preset.label}</span>
                  </span>
                  <span className={styles.presetCardDesc}>
                    {preset[ru ? 'descriptionRu' : 'descriptionEn']}
                  </span>
                </button>
              ))}
            </div>
          </section>

          <div className={styles.panel}>
            <div className={styles.emptyWrap}>
              <UIEmptyState
                icon={<UIIcon name="webhook" size="xl" />}
                title={t('admin.connections.emptyTitle', undefined, 'No connections yet')}
                description={t(
                  'admin.connections.emptyDescription',
                  undefined,
                  'Choose a provider above to generate a webhook URL and signing secret.',
                )}
                action={
                  <UIButton variant="default" icon={<UIIcon name="plus" size="base" />} onClick={() => openCreateDrawer('github')}>
                    {t('admin.connections.newConnection', undefined, 'New connection')}
                  </UIButton>
                }
              />
            </div>
          </div>
        </>
      ) : (
        <>
          <div className={styles.panel}>
            <ul className={styles.list}>
              {connections.map((connection) => {
                const status = connectionStatus(connection, t);
                const preset = presetById(connection.provider);
                const isBusy = busyId === connection.connectionId;
                const repoIds = connection.sourceBindings?.repositoryIds ?? [];
                const rotationActive =
                  connection.hasPreviousSecret &&
                  (connection.previousExpiresAt === undefined ||
                    connection.previousExpiresAt > Date.now());

                return (
                  <li key={connection.connectionId} className={styles.row}>
                    <div className={styles.rowMain}>
                      <div className={styles.rowTitleLine}>
                        <span className={styles.rowName}>{connection.connectionId}</span>
                        <UITag variant="neutral">{preset.label}</UITag>
                        <UIStatusMark tone={status.tone} label={status.label} />
                        <UITag variant="neutral">{connection.auth.type.toUpperCase()}</UITag>
                        {repoIds.map((repoId) => (
                          <UITag key={repoId} variant="info">
                            {t('admin.connections.repoTag', { repoId }, `Repo: ${repoId}`)}
                          </UITag>
                        ))}
                      </div>
                      <div className={styles.rowMeta}>
                        <span className={styles.mono}>
                          {connection.webhookUrl || `/webhooks/v1/${connection.connectionId}`}
                        </span>
                        <UICopyButton
                          value={connection.webhookUrl || defaultWebhookUrl(connection.connectionId)}
                          label={t('admin.connections.copyUrl', undefined, 'Copy URL')}
                          copiedLabel={t('admin.connections.copied', undefined, 'Copied')}
                        />
                      </div>
                      {rotationActive && (
                        <p className={styles.graceNote}>
                          {connection.previousExpiresAt
                            ? t(
                                'admin.connections.graceUntil',
                                { until: formatTimestamp(connection.previousExpiresAt) },
                                `Dual-secret grace period active until ${formatTimestamp(connection.previousExpiresAt)}.`,
                              )
                            : t('admin.connections.graceActive', undefined, 'Dual-secret grace period active.')}
                        </p>
                      )}
                    </div>
                    <div className={styles.rowActions}>
                      <UIButton
                        size="small"
                        disabled={isBusy}
                        icon={<UIIcon name="key" size="sm" />}
                        onClick={() => setRotateTarget(connection)}
                      >
                        {t('admin.connections.rotateSecret', undefined, 'Rotate secret')}
                      </UIButton>
                      <UIButton
                        size="small"
                        disabled={isBusy}
                        onClick={() => void handleToggleEnabled(connection)}
                      >
                        {connection.enabled
                          ? t('admin.connections.pause', undefined, 'Pause')
                          : t('admin.connections.resume', undefined, 'Resume')}
                      </UIButton>
                      <UIButton
                        size="small"
                        variant="text"
                        onClick={() => {
                          setSelectedConnectionId(connection.connectionId);
                          setActiveTab('deliveries');
                        }}
                      >
                        {t('admin.connections.deliveries', undefined, 'Deliveries')}
                      </UIButton>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>

          <section className={styles.quickAddBar} aria-label={t('admin.connections.quickAddAria', undefined, 'Quick add')}>
            <span className={styles.quickAddLabel}>
              {t('admin.connections.quickAddLabel', undefined, '+ Quick add:')}
            </span>
            <div className={styles.quickAddPills}>
              {PROVIDER_PRESETS.map((preset) => (
                <UIButton
                  key={preset.id}
                  size="small"
                  icon={preset.icon}
                  onClick={() => openCreateDrawer(preset.id)}
                >
                  {preset.id === 'custom'
                    ? t('admin.connections.customPreset', undefined, 'Custom')
                    : preset.label}
                </UIButton>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );

  const deliveriesTabContent = (
    <div className={styles.tabBody}>
      {connections.length > 0 && (
        <div className={styles.deliveriesToolbar}>
          <div className={styles.connectionPicker}>
            <UISelect
              fullWidth
              aria-label={t('admin.connections.connectionLabel', undefined, 'Connection')}
              placeholder={t('admin.connections.selectConnectionPlaceholder', undefined, 'Select a connection')}
              value={selectedConnectionId}
              options={connections.map((item) => ({
                value: item.connectionId,
                label: `${presetById(item.provider).label} · ${item.connectionId}`,
              }))}
              onChange={(value) => setSelectedConnectionId(String(value))}
            />
          </div>
          <UIButton
            icon={<UIIcon name="refresh" size="sm" />}
            disabled={!selectedConnectionId || deliveriesLoading}
            onClick={() => void loadDeliveries(selectedConnectionId)}
          >
            {t('admin.connections.refresh', undefined, 'Refresh')}
          </UIButton>
        </div>
      )}

      {deliveriesLoading ? (
        <UISkeletonTable
          columns={['120px', '1fr', '90px', '110px']}
          rows={4}
          label={t('admin.connections.loadingDeliveries', undefined, 'Loading deliveries…')}
        />
      ) : !selectedConnectionId ? (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UIEmptyState
              title={t('admin.connections.createFirstTitle', undefined, 'Create a connection first')}
              description={t(
                'admin.connections.createFirstDescription',
                undefined,
                'Accepted and rejected webhook requests will appear here.',
              )}
              action={
                <UIButton variant="primary" icon={<UIIcon name="plus" size="base" />} onClick={() => openCreateDrawer('github')}>
                  {t('admin.connections.newConnection', undefined, 'New connection')}
                </UIButton>
              }
            />
          </div>
        </div>
      ) : deliveries.length === 0 ? (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UIEmptyState
              title={t('admin.connections.noDeliveriesTitle', undefined, 'No deliveries yet')}
              description={t(
                'admin.connections.noDeliveriesDescription',
                undefined,
                'Send a test ping from your provider to verify signature checks and delivery.',
              )}
            />
          </div>
        </div>
      ) : (
        <div className={styles.panel}>
          <ul className={styles.list}>
            {deliveries.map((delivery) => {
              const info = deliveryStatusDisplay(delivery, t);
              return (
                <li key={delivery.deliveryId} className={styles.row}>
                  <div className={styles.rowMain}>
                    <div className={styles.rowTitleLine}>
                      <UITag variant={info.variant}>{info.label}</UITag>
                      <span className={styles.rowName}>{info.reason}</span>
                    </div>
                    <div className={styles.rowMeta}>
                      <span>{formatTimestamp(delivery.createdAt)}</span>
                      <span className={styles.mono}>{delivery.eventId}</span>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );

  return (
    <UIPage>
      <div className={styles.pageHeader}>
        <UIPageHeader
          title={t('admin.connections.title', undefined, 'Connections')}
          description={t(
            'admin.connections.description',
            undefined,
            'Signed inbound webhooks, secret rollover, and delivery checks.',
          )}
          actions={
            <div className={styles.headerActions}>
              <UIButton
                variant="primary"
                icon={<UIIcon name="plus" size="base" />}
                onClick={() => openCreateDrawer('github')}
              >
                {t('admin.connections.newConnection', undefined, 'New connection')}
              </UIButton>
            </div>
          }
        />
      </div>

      {error && (
        <div className={styles.notice}>
          <UIAlert
            variant="error"
            showIcon
            closable
            onClose={() => setError(null)}
            message={error}
          />
        </div>
      )}

      <div className={styles.tabsWrap}>
        <UITabs
          activeKey={activeTab}
          onChange={(key) => setActiveTab(key === 'deliveries' ? 'deliveries' : 'connections')}
          items={[
            {
              key: 'connections',
              label: t('admin.connections.tabConnections', undefined, 'Connections'),
              children: connectionsTabContent,
            },
            {
              key: 'deliveries',
              label: t('admin.connections.tabDeliveries', undefined, 'Deliveries'),
              children: deliveriesTabContent,
            },
          ]}
        />
      </div>

      <UIConfirmModal
        open={Boolean(rotateTarget)}
        title={t('admin.connections.rotateModalTitle', undefined, 'Rotate signing secret?')}
        description={
          rotateTarget
            ? t(
                'admin.connections.rotateModalDescription',
                { id: rotateTarget.connectionId },
                `A new one-time signing secret will be generated for “${rotateTarget.connectionId}”. The previous secret remains valid for 24 hours so incoming webhooks continue working during rollover.`,
              )
            : undefined
        }
        confirmLabel={t('admin.connections.rotateSecret', undefined, 'Rotate secret')}
        cancelLabel={t('admin.connections.cancel', undefined, 'Cancel')}
        loading={Boolean(rotateTarget && busyId === rotateTarget.connectionId)}
        onCancel={() => setRotateTarget(null)}
        onConfirm={async () => {
          if (!rotateTarget) {
            return;
          }
          const target = rotateTarget;
          await handleRotateSecret(target);
          setRotateTarget(null);
        }}
      />

      <UIDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={t('admin.connections.createDrawerTitle', undefined, 'Create connection')}
        width={460}
        mobileBottomSheet
        footer={
          <div className={styles.drawerFooter}>
            <UIButton onClick={() => setDrawerOpen(false)}>
              {t('admin.connections.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton variant="primary" htmlType="submit" form="connection-create-form" loading={creating}>
              {t('admin.connections.createSubmit', undefined, 'Create connection')}
            </UIButton>
          </div>
        }
      >
        <form id="connection-create-form" className={styles.formStack} onSubmit={(event) => void handleCreate(event)}>
          {drawerError && <UIAlert variant="error" showIcon message={drawerError} />}

          <UIField label={t('admin.connections.providerLabel', undefined, 'Provider')} required>
            <UISelect
              fullWidth
              aria-label={t('admin.connections.providerLabel', undefined, 'Provider')}
              value={provider}
              options={PROVIDER_PRESETS.map((preset) => ({
                value: preset.id,
                label: preset.label,
              }))}
              onChange={(value) => setProvider(String(value) as ConnectionProvider)}
            />
          </UIField>

          <UIField
            label={t('admin.connections.connectionIdLabel', undefined, 'Connection ID')}
            hint={t('admin.connections.connectionIdHint', undefined, 'Optional. Used in the generated webhook URL.')}
          >
            <UIInput
              value={connectionIdInput}
              placeholder={t('admin.connections.connectionIdPlaceholder', undefined, 'e.g. github-main')}
              onChange={setConnectionIdInput}
            />
          </UIField>

          <UIField
            label={t('admin.connections.repoBindingLabel', undefined, 'Repository binding')}
            hint={t(
              'admin.connections.repoBindingHint',
              undefined,
              'Optional. Comma-separated IDs. GitHub ping events can populate this automatically.',
            )}
          >
            <UIInput
              value={repoBindingInput}
              placeholder={t('admin.connections.repoBindingPlaceholder', undefined, 'e.g. 123456, 789012')}
              onChange={setRepoBindingInput}
            />
          </UIField>

          <UIAlert
            variant="info"
            showIcon
            message={t(
              'admin.connections.signatureInfo',
              { authType: presetById(provider).auth.type.toUpperCase() },
              `Signature verification: ${presetById(provider).auth.type.toUpperCase()}. Your signing secret will be shown once after creation.`,
            )}
          />
        </form>
      </UIDrawer>
    </UIPage>
  );
}
