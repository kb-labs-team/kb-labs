import * as React from 'react';
import { GitBranch, KeyRound, Plus, RefreshCw, ShieldAlert, Webhook } from 'lucide-react';
import {
  UIAlert,
  UIButton,
  UIConfirmModal,
  UICopyButton,
  UIDrawer,
  UIEmptyState,
  UIField,
  UIInput,
  UIPage,
  UIPageHeader,
  UISelect,
  UISkeleton,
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
    icon: <GitBranch size={16} aria-hidden="true" />,
  },
  {
    id: 'argocd',
    label: 'ArgoCD',
    auth: { type: 'secret', header: 'X-Argo-Webhook-Secret' },
    descriptionEn: 'Sync failures, health changes, and rollouts.',
    descriptionRu: 'Сбои синхронизации, статусы и выкладки.',
    icon: <RefreshCw size={16} aria-hidden="true" />,
  },
  {
    id: 'sentry',
    label: 'Sentry',
    auth: { type: 'hmac', header: 'Sentry-Hook-Signature' },
    descriptionEn: 'Error spikes and production issue alerts.',
    descriptionRu: 'Всплески ошибок и алерты из продакшена.',
    icon: <ShieldAlert size={16} aria-hidden="true" />,
  },
  {
    id: 'custom',
    label: 'Custom Webhook',
    auth: { type: 'hmac', header: 'X-Webhook-Signature' },
    descriptionEn: 'Signed JSON webhooks from any external tool.',
    descriptionRu: 'Подписанные JSON-вебхуки из любого сервиса.',
    icon: <Webhook size={16} aria-hidden="true" />,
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

function connectionStatus(
  connection: RedactedConnection,
  ru: boolean,
): { tone: 'success' | 'warning' | 'info' | 'default'; label: string } {
  if (!connection.enabled) {
    return { tone: 'default', label: ru ? 'На паузе' : 'Paused' };
  }
  const rotationActive =
    connection.hasPreviousSecret &&
    (connection.previousExpiresAt === undefined || connection.previousExpiresAt > Date.now());
  if (rotationActive) {
    return { tone: 'warning', label: ru ? 'Ротация активна' : 'Rotation active' };
  }
  const hasBinding =
    Boolean(connection.sourceBindings?.installationId) ||
    Boolean(connection.sourceBindings?.repositoryIds?.length) ||
    Boolean(connection.lastDeliveryAt);
  if (hasBinding) {
    return { tone: 'success', label: ru ? 'Подключено' : 'Connected' };
  }
  return { tone: 'info', label: ru ? 'Ожидание проверки…' : 'Waiting for ping…' };
}

function deliveryStatusDisplay(
  delivery: ConnectionDelivery,
  ru: boolean,
): { variant: 'success' | 'warning' | 'error' | 'info' | 'default'; label: string; reason: string } {
  const status = delivery.status.toLowerCase();
  const reasonRaw = (delivery.reason ?? '').toLowerCase();

  if (reasonRaw.includes('rate_limit') || status === 'rate_limited') {
    return {
      variant: 'warning',
      label: ru ? 'Превышен лимит' : 'Rate limited',
      reason: ru
        ? 'Слишком много запросов за короткое время. Проверьте частоту отправки.'
        : 'Too many requests in a short window. Check sender frequency.',
    };
  }
  if (reasonRaw.includes('signature') || reasonRaw.includes('auth') || status === 'rejected' || status === 'invalid_signature') {
    return {
      variant: 'error',
      label: ru ? 'Неверная подпись' : 'Invalid signature',
      reason: ru
        ? 'Подпись запроса не совпала с текущим или резервным секретом.'
        : 'The request signature did not match the active or grace-period secret.',
    };
  }
  if (status === 'suppressed' || status === 'filtered') {
    return {
      variant: 'default',
      label: ru ? 'Отфильтровано' : 'Filtered',
      reason: ru
        ? 'Событие принято, но не подошло под фильтры активных триггеров.'
        : 'Event was accepted but did not match active trigger filters.',
    };
  }
  if (status === 'admitted' || status === 'delivered') {
    return {
      variant: 'success',
      label: ru ? 'Доставлено' : 'Delivered',
      reason: ru
        ? 'Событие проверено и передано в обработку.'
        : 'Event verified and handed off for execution.',
    };
  }
  if (status === 'retry') {
    return {
      variant: 'warning',
      label: ru ? 'Повторная попытка' : 'Retrying',
      reason: ru
        ? 'Доставка временно отложена и будет повторена автоматически.'
        : 'Delivery is temporarily delayed and will retry automatically.',
    };
  }
  if (status === 'dead_letter' || status === 'expired') {
    return {
      variant: 'error',
      label: ru ? 'Не доставлено' : 'Failed',
      reason: ru
        ? 'Событие не удалось обработать в отведённое время.'
        : 'Event could not be processed within the delivery window.',
    };
  }
  return {
    variant: 'info',
    label: ru ? 'В очереди' : 'Queued',
    reason: ru
      ? 'Ожидает проверки и передачи в процесс.'
      : 'Waiting to be matched and started.',
  };
}

export function PlatformConnectionsPage() {
  const { locale } = useLocale();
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
          ru ? 'Не удалось загрузить подключения.' : 'Could not load connections.',
        ),
      );
    } finally {
      setLoading(false);
    }
  }, [ru]);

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
            ru ? 'Не удалось загрузить историю доставок.' : 'Could not load deliveries.',
          ),
        );
      } finally {
        setDeliveriesLoading(false);
      }
    },
    [ru],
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
          ru ? 'Не удалось создать подключение.' : 'Could not create connection.',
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
          ru ? 'Не удалось обновить секрет.' : 'Could not rotate secret.',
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
          ru ? 'Не удалось изменить статус подключения.' : 'Could not update connection status.',
        ),
      );
    } finally {
      setBusyId(null);
    }
  };

  const formatTimestamp = (value?: number) => {
    if (!value) {
      return ru ? '—' : '—';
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
            ? ru
              ? 'Секрет обновлён'
              : 'Signing secret rotated'
            : ru
              ? 'Подключение создано'
              : 'Connection created'
        }
        message={
          revealedSecret.isRotation
            ? ru
              ? `Новый секрет показан один раз. Предыдущий секрет действует${
                  revealedSecret.previousExpiresAt
                    ? ` до ${formatTimestamp(revealedSecret.previousExpiresAt)}`
                    : ' в течение льготного периода'
                }, чтобы текущие события не терялись.`
              : `Copy the new signing secret now — it is shown only once. The previous secret stays valid${
                  revealedSecret.previousExpiresAt
                    ? ` until ${formatTimestamp(revealedSecret.previousExpiresAt)}`
                    : ' during the grace period'
                } so incoming events keep working during rollover.`
            : ru
              ? 'Секрет подписи показан только один раз. Скопируйте URL и секрет в настройки вебхуков провайдера.'
              : 'This signing secret is shown only once. Copy both the webhook URL and secret into your provider settings.'
        }
      />
      <div className={styles.panel}>
        <div className={styles.row}>
          <div className={styles.rowMain}>
            <div className={styles.sectionTitle}>{ru ? 'URL вебхука' : 'Webhook URL'}</div>
            <div className={styles.copyRow}>
              <span className={styles.copyValue}>{revealedSecret.webhookUrl}</span>
              <UICopyButton
                value={revealedSecret.webhookUrl}
                label={ru ? 'Копировать' : 'Copy'}
                copiedLabel={ru ? 'Скопировано' : 'Copied'}
              />
            </div>
          </div>
        </div>
        <div className={styles.row}>
          <div className={styles.rowMain}>
            <div className={styles.sectionTitle}>{ru ? 'Секрет подписи' : 'Signing secret'}</div>
            <div className={styles.copyRow}>
              <span className={styles.copyValue}>{revealedSecret.secret}</span>
              <UICopyButton
                value={revealedSecret.secret}
                label={ru ? 'Копировать' : 'Copy'}
                copiedLabel={ru ? 'Скопировано' : 'Copied'}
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
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UISkeleton active lines={3} />
          </div>
        </div>
      ) : connections.length === 0 ? (
        <>
          <section className={styles.presetSection} aria-label={ru ? 'Пресеты провайдеров' : 'Provider presets'}>
            <h2 className={styles.sectionTitle}>{ru ? 'Быстрое подключение' : 'Provider presets'}</h2>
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
                    {ru ? preset.descriptionRu : preset.descriptionEn}
                  </span>
                </button>
              ))}
            </div>
          </section>

          <div className={styles.panel}>
            <div className={styles.emptyWrap}>
              <UIEmptyState
                icon={<Webhook size={24} />}
                title={ru ? 'Подключений пока нет' : 'No connections yet'}
                description={
                  ru
                    ? 'Выберите провайдера выше, чтобы получить URL вебхука и секрет подписи.'
                    : 'Choose a provider above to generate a webhook URL and signing secret.'
                }
                action={
                  <UIButton variant="default" icon={<Plus size={16} />} onClick={() => openCreateDrawer('github')}>
                    {ru ? 'Новое подключение' : 'New connection'}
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
                const status = connectionStatus(connection, ru);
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
                            {ru ? `Репозиторий: ${repoId}` : `Repo: ${repoId}`}
                          </UITag>
                        ))}
                      </div>
                      <div className={styles.rowMeta}>
                        <span className={styles.mono}>
                          {connection.webhookUrl || `/webhooks/v1/${connection.connectionId}`}
                        </span>
                        <UICopyButton
                          value={connection.webhookUrl || defaultWebhookUrl(connection.connectionId)}
                          label={ru ? 'Копировать URL' : 'Copy URL'}
                          copiedLabel={ru ? 'Скопировано' : 'Copied'}
                        />
                      </div>
                      {rotationActive && (
                        <p className={styles.graceNote}>
                          {ru
                            ? `Идёт переходный период смены секрета${
                                connection.previousExpiresAt
                                  ? ` до ${formatTimestamp(connection.previousExpiresAt)}`
                                  : ''
                              }.`
                            : `Dual-secret grace period active${
                                connection.previousExpiresAt
                                  ? ` until ${formatTimestamp(connection.previousExpiresAt)}`
                                  : ''
                              }.`}
                        </p>
                      )}
                    </div>
                    <div className={styles.rowActions}>
                      <UIButton
                        size="small"
                        disabled={isBusy}
                        icon={<KeyRound size={14} />}
                        onClick={() => setRotateTarget(connection)}
                      >
                        {ru ? 'Обновить секрет' : 'Rotate secret'}
                      </UIButton>
                      <UIButton
                        size="small"
                        disabled={isBusy}
                        onClick={() => void handleToggleEnabled(connection)}
                      >
                        {connection.enabled
                          ? ru
                            ? 'Пауза'
                            : 'Pause'
                          : ru
                            ? 'Возобновить'
                            : 'Resume'}
                      </UIButton>
                      <UIButton
                        size="small"
                        variant="text"
                        onClick={() => {
                          setSelectedConnectionId(connection.connectionId);
                          setActiveTab('deliveries');
                        }}
                      >
                        {ru ? 'Доставки' : 'Deliveries'}
                      </UIButton>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>

          <section className={styles.quickAddBar} aria-label={ru ? 'Быстрое подключение' : 'Quick add'}>
            <span className={styles.quickAddLabel}>
              {ru ? '+ Быстро добавить:' : '+ Quick add:'}
            </span>
            <div className={styles.quickAddPills}>
              {PROVIDER_PRESETS.map((preset) => (
                <UIButton
                  key={preset.id}
                  size="small"
                  icon={preset.icon}
                  onClick={() => openCreateDrawer(preset.id)}
                >
                  {preset.id === 'custom' ? (ru ? 'Свой' : 'Custom') : preset.label}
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
              aria-label={ru ? 'Подключение' : 'Connection'}
              placeholder={ru ? 'Выберите подключение' : 'Select a connection'}
              value={selectedConnectionId}
              options={connections.map((item) => ({
                value: item.connectionId,
                label: `${presetById(item.provider).label} · ${item.connectionId}`,
              }))}
              onChange={(value) => setSelectedConnectionId(String(value))}
            />
          </div>
          <UIButton
            icon={<RefreshCw size={14} />}
            disabled={!selectedConnectionId || deliveriesLoading}
            onClick={() => void loadDeliveries(selectedConnectionId)}
          >
            {ru ? 'Обновить' : 'Refresh'}
          </UIButton>
        </div>
      )}

      {deliveriesLoading ? (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UISkeleton active lines={3} />
          </div>
        </div>
      ) : !selectedConnectionId ? (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UIEmptyState
              title={ru ? 'Сначала создайте подключение' : 'Create a connection first'}
              description={
                ru
                  ? 'Здесь появятся принятые и отклонённые события вебхуков.'
                  : 'Accepted and rejected webhook requests will appear here.'
              }
              action={
                <UIButton variant="primary" icon={<Plus size={16} />} onClick={() => openCreateDrawer('github')}>
                  {ru ? 'Новое подключение' : 'New connection'}
                </UIButton>
              }
            />
          </div>
        </div>
      ) : deliveries.length === 0 ? (
        <div className={styles.panel}>
          <div className={styles.emptyWrap}>
            <UIEmptyState
              title={ru ? 'Событий пока нет' : 'No deliveries yet'}
              description={
                ru
                  ? 'Отправьте тестовый ping от провайдера, чтобы проверить подпись и доставку.'
                  : 'Send a test ping from your provider to verify signature checks and delivery.'
              }
            />
          </div>
        </div>
      ) : (
        <div className={styles.panel}>
          <ul className={styles.list}>
            {deliveries.map((delivery) => {
              const info = deliveryStatusDisplay(delivery, ru);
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
          title={ru ? 'Подключения' : 'Connections'}
          description={
            ru
              ? 'Входящие вебхуки с проверкой подписи, сменой секретов и журналом доставок.'
              : 'Signed inbound webhooks, secret rollover, and delivery checks.'
          }
          actions={
            <div className={styles.headerActions}>
              <UIButton
                variant="primary"
                icon={<Plus size={16} />}
                onClick={() => openCreateDrawer('github')}
              >
                {ru ? 'Новое подключение' : 'New connection'}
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
              label: ru ? 'Подключения' : 'Connections',
              children: connectionsTabContent,
            },
            {
              key: 'deliveries',
              label: ru ? 'Доставки' : 'Deliveries',
              children: deliveriesTabContent,
            },
          ]}
        />
      </div>

      <UIConfirmModal
        open={Boolean(rotateTarget)}
        title={ru ? 'Обновить секрет подписи?' : 'Rotate signing secret?'}
        description={
          rotateTarget
            ? ru
              ? `Для подключения «${rotateTarget.connectionId}» будет создан новый одноразовый секрет подписи. Предыдущий секрет останется действительным в течение 24 часов, чтобы входящие вебхуки не прерывались.`
              : `A new one-time signing secret will be generated for “${rotateTarget.connectionId}”. The previous secret remains valid for 24 hours so incoming webhooks continue working during rollover.`
            : undefined
        }
        confirmLabel={ru ? 'Обновить секрет' : 'Rotate secret'}
        cancelLabel={ru ? 'Отмена' : 'Cancel'}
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
        title={ru ? 'Новое подключение' : 'Create connection'}
        width={460}
        mobileBottomSheet
        footer={
          <div className={styles.drawerFooter}>
            <UIButton onClick={() => setDrawerOpen(false)}>
              {ru ? 'Отмена' : 'Cancel'}
            </UIButton>
            <UIButton variant="primary" htmlType="submit" form="connection-create-form" loading={creating}>
              {ru ? 'Создать подключение' : 'Create connection'}
            </UIButton>
          </div>
        }
      >
        <form id="connection-create-form" className={styles.formStack} onSubmit={(event) => void handleCreate(event)}>
          {drawerError && <UIAlert variant="error" showIcon message={drawerError} />}

          <UIField label={ru ? 'Провайдер' : 'Provider'} required>
            <UISelect
              fullWidth
              aria-label={ru ? 'Провайдер' : 'Provider'}
              value={provider}
              options={PROVIDER_PRESETS.map((preset) => ({
                value: preset.id,
                label: preset.label,
              }))}
              onChange={(value) => setProvider(String(value) as ConnectionProvider)}
            />
          </UIField>

          <UIField
            label={ru ? 'Идентификатор подключения' : 'Connection ID'}
            hint={
              ru
                ? 'Необязательно. Используется в адресе вебхука.'
                : 'Optional. Used in the generated webhook URL.'
            }
          >
            <UIInput
              value={connectionIdInput}
              placeholder={ru ? 'например, github-main' : 'e.g. github-main'}
              onChange={setConnectionIdInput}
            />
          </UIField>

          <UIField
            label={ru ? 'Привязка к репозиториям' : 'Repository binding'}
            hint={
              ru
                ? 'Необязательно. Заполняется автоматически после первого ping от GitHub.'
                : 'Optional. Comma-separated IDs. GitHub ping events can populate this automatically.'
            }
          >
            <UIInput
              value={repoBindingInput}
              placeholder={ru ? 'org/repo' : 'e.g. 123456, 789012'}
              onChange={setRepoBindingInput}
            />
          </UIField>

          <UIAlert
            variant="info"
            showIcon
            message={
              ru
                ? `Проверка подписи: ${presetById(provider).auth.type.toUpperCase()}. Секрет будет показан один раз после создания.`
                : `Signature verification: ${presetById(provider).auth.type.toUpperCase()}. Your signing secret will be shown once after creation.`
            }
          />
        </form>
      </UIDrawer>
    </UIPage>
  );
}
