import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import { useProjects } from '@kb-labs/studio-data-client';
import {
  UIAlert,
  UIButton,
  UICard,
  UICheckbox,
  UICodeBlock,
  UIConfirmModal,
  UIEmptyState,
  UIField,
  UIIcon,
  UIInput,
  UIModal,
  UIPage,
  UIPageHeader,
  UISelect,
  UIStatusMark,
  UITimestamp,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import { useQueryClient } from '@tanstack/react-query';
import { WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import { useAuth } from '../auth/auth-provider';
import { getStudioAccess } from '../auth/studio-access';
import { authQueryKeys, usePlatformAppsQuery } from '../auth/use-auth-queries.js';
import { useDataSources } from '@/providers/data-sources-provider';
import { authClient } from '../auth/shared-client.js';
import styles from './account-pages.module.css';

const MS_PER_DAY = 86_400_000;

const CAPABILITY_KEYS = [
  'llm',
  'embeddings',
  'vectorStore',
  'cache',
  'analytics',
  'storage',
  'events',
] as const;

type PlatformCapability = (typeof CAPABILITY_KEYS)[number];

interface PlatformAppPermissions {
  platform?: Record<string, unknown>;
  [key: string]: unknown;
}

interface PlatformAppRecord {
  appId: string;
  name: string;
  tenantId: string;
  projectId: string;
  manifestPermissions: PlatformAppPermissions;
  createdBy: string;
  issuedAt: number;
  expiresAt?: number;
  revokedAt?: number;
}

interface PlatformAppsListResponse {
  apps: PlatformAppRecord[];
}

interface CreatePlatformAppResponse {
  app: PlatformAppRecord;
  token: string;
}

interface RevealedApp {
  app: PlatformAppRecord;
  token: string;
}

function readErrorMessage(err: unknown, fallback: string): string {
  const rawError = (err as { body?: { error?: string | { message?: string } } }).body?.error;
  if (typeof rawError === 'string' && rawError.trim().length > 0) {
    return rawError;
  }
  if (
    rawError &&
    typeof rawError === 'object' &&
    typeof rawError.message === 'string' &&
    rawError.message.trim().length > 0
  ) {
    return rawError.message;
  }
  return fallback;
}

function listGrantedCapabilities(permissions: PlatformAppPermissions | undefined): string[] {
  const platform = permissions?.platform;
  if (!platform || typeof platform !== 'object') {
    return [];
  }
  return Object.entries(platform)
    .filter(([, value]) => Boolean(value))
    .map(([key]) => key);
}

const SAMPLE_ENDPOINTS: Record<PlatformCapability, { path: string; body: string }> = {
  llm: { path: '/platform/v1/llm/complete', body: '{"args":["Hello from platform app"]}' },
  embeddings: { path: '/platform/v1/embeddings/embed', body: '{"args":["sample text"]}' },
  vectorStore: { path: '/platform/v1/vectorStore/count', body: '{"args":[]}' },
  cache: { path: '/platform/v1/cache/get', body: '{"args":["items:1"]}' },
  analytics: { path: '/platform/v1/analytics/track', body: '{"args":["app.heartbeat",{}]}' },
  storage: { path: '/platform/v1/storage/list', body: '{"args":[""]}' },
  events: { path: '/platform/v1/events/publish', body: '{"args":["app.event",{}]}' },
};

function buildGatewaySnippet(revealed: RevealedApp): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://gateway.example.com';
  const caps = listGrantedCapabilities(revealed.app.manifestPermissions);
  const firstCap = caps.find((c): c is PlatformCapability =>
    (CAPABILITY_KEYS as readonly string[]).includes(c),
  ) ?? 'cache';
  const sample = SAMPLE_ENDPOINTS[firstCap];
  return [
    `curl -X POST "${origin}${sample.path}" \\`,
    `  -H "Authorization: Bearer ${revealed.token}" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -d '${sample.body}'`,
  ].join('\n');
}

function PlatformAppsContent() {
  const { locale, t } = useLocale();
  const queryClient = useQueryClient();
  const auth = useAuth();
  const canWrite = auth.status === 'authenticated' && (
    auth.permissions.has(WILDCARD_PERMISSION) ||
    auth.permissions.has('platform-settings:write')
  );
  const sources = useDataSources();
  const { data: projects } = useProjects(sources.projects);
  const appsQuery = usePlatformAppsQuery<PlatformAppRecord>();
  const apps = appsQuery.data ?? [];
  const projectNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const proj of projects ?? []) {
      map.set(proj.id, proj.name ?? proj.id);
    }
    return map;
  }, [projects]);

  const [registerOpen, setRegisterOpen] = React.useState(false);
  const [name, setName] = React.useState('');
  const [projectId, setProjectId] = React.useState('');
  const [ttlDays, setTtlDays] = React.useState('');
  const [selectedCaps, setSelectedCaps] = React.useState<Set<PlatformCapability>>(() => new Set());
  const [creating, setCreating] = React.useState(false);
  const [revealed, setRevealed] = React.useState<RevealedApp | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = React.useState<PlatformAppRecord | null>(null);
  const [revoking, setRevoking] = React.useState(false);
  const error = actionError ?? (appsQuery.isError
    ? t('admin.apps.loadError', undefined, 'Failed to load platform apps.')
    : null);

  const load = React.useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: authQueryKeys.platformApps() });
  }, [queryClient]);

  const capabilityMeta = React.useMemo<Record<PlatformCapability, { label: string; description: string }>>(
    () => ({
      llm: {
        label: t('admin.apps.cap.llm', undefined, 'LLM'),
        description: t('admin.apps.cap.llmDesc', undefined, 'Text generation and chat completions'),
      },
      embeddings: {
        label: t('admin.apps.cap.embeddings', undefined, 'Embeddings'),
        description: t('admin.apps.cap.embeddingsDesc', undefined, 'Vector embedding generation'),
      },
      vectorStore: {
        label: t('admin.apps.cap.vectorStore', undefined, 'Vector store'),
        description: t('admin.apps.cap.vectorStoreDesc', undefined, 'Similarity search and vector indexing'),
      },
      cache: {
        label: t('admin.apps.cap.cache', undefined, 'Cache'),
        description: t('admin.apps.cap.cacheDesc', undefined, 'Namespaced key-value caching'),
      },
      analytics: {
        label: t('admin.apps.cap.analytics', undefined, 'Analytics'),
        description: t('admin.apps.cap.analyticsDesc', undefined, 'Event tracking and telemetry ingestion'),
      },
      storage: {
        label: t('admin.apps.cap.storage', undefined, 'Storage'),
        description: t('admin.apps.cap.storageDesc', undefined, 'Object and file storage access'),
      },
      events: {
        label: t('admin.apps.cap.events', undefined, 'Events'),
        description: t('admin.apps.cap.eventsDesc', undefined, 'Publish and subscribe on the event bus'),
      },
    }),
    [t],
  );

  const setError = setActionError;

  const toggleCapability = (cap: PlatformCapability, checked: boolean) => {
    setSelectedCaps((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(cap);
      } else {
        next.delete(cap);
      }
      return next;
    });
  };

  const handleCreate = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(t('admin.apps.nameRequired', undefined, 'Enter a name for the platform app.'));
      return;
    }
    if (selectedCaps.size === 0) {
      setError(t('admin.apps.capabilityRequired', undefined, 'Select at least one platform capability.'));
      return;
    }

    const platformGrants: Record<string, boolean> = {};
    for (const cap of CAPABILITY_KEYS) {
      if (selectedCaps.has(cap)) {
        platformGrants[cap] = true;
      }
    }

    const payload: {
      name: string;
      projectId?: string;
      permissions: { platform: Record<string, boolean> };
      ttlMs?: number;
    } = {
      name: trimmedName,
      ...(projectId ? { projectId } : {}),
      permissions: { platform: platformGrants },
      ...(ttlDays ? { ttlMs: Number(ttlDays) * MS_PER_DAY } : {}),
    };

    setCreating(true);
    setError(null);
    try {
      const result = await authClient.fetch<CreatePlatformAppResponse>('/auth/apps', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setRevealed({ app: result.app, token: result.token });
      setName('');
      setSelectedCaps(new Set());
      setTtlDays('');
      setProjectId('');
      setRegisterOpen(false);
      await load();
    } catch (err: unknown) {
      setError(readErrorMessage(err, t('admin.apps.createError', undefined, 'Failed to register the platform app.')));
    } finally {
      setCreating(false);
    }
  };

  const confirmRevoke = async () => {
    if (!revokeTarget) {
      return;
    }
    setRevoking(true);
    setError(null);
    try {
      await authClient.fetch<{ ok: boolean }>(
        `/auth/apps/${encodeURIComponent(revokeTarget.appId)}/revoke`,
        { method: 'POST' },
      );
      setRevokeTarget(null);
      await load();
    } catch (err: unknown) {
      setError(
        readErrorMessage(
          err,
          t(
            'admin.apps.revokeError',
            { name: revokeTarget.name },
            'Could not revoke {name}. Refresh the list and try again.',
          ),
        ),
      );
    } finally {
      setRevoking(false);
    }
  };

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={t('admin.apps.title', undefined, 'Platform apps')}
        description={t(
          'admin.apps.description',
          undefined,
          'Register machine applications with scoped platform capabilities and manage their credentials.',
        )}
        actions={canWrite ? (
          <UIButton variant="primary" icon={<UIIcon name="plus" size="sm" />} onClick={() => setRegisterOpen(true)}>
            {t('admin.apps.createButton', undefined, 'Register app')}
          </UIButton>
        ) : undefined}
      />

      {error && (
        <div className={styles.formError}>
          <UIAlert variant="error" showIcon message={error} />
        </div>
      )}

      {revealed && (
        <UICard
          className={styles.tokenCreateCard}
          status="warning"
          title={t(
            'admin.apps.revealTitle',
            { name: revealed.app.name },
            'App registered: {name}',
          )}
          extra={(
            <UIButton size="small" onClick={() => setRevealed(null)}>
              {t('admin.apps.dismissReveal', undefined, 'Dismiss')}
            </UIButton>
          )}
        >
          <div className={styles.formError}>
            <UIAlert
              variant="warning"
              showIcon
              message={t(
                'admin.apps.revealOnceNote',
                undefined,
                'Copy this token now. It is shown only once and cannot be retrieved later.',
              )}
            />
          </div>
          <div className={styles.formError}>
            <UICodeBlock
              title={t('admin.apps.revealCredentialsTitle', undefined, 'App credentials')}
              language="env"
              copyable
              code={`APP_ID=${revealed.app.appId}\nKB_APP_TOKEN=${revealed.token}`}
            />
          </div>
          <UICodeBlock
            title={t('admin.apps.revealSnippetTitle', undefined, 'Gateway usage snippet')}
            language="bash"
            copyable
            defaultWrap
            code={buildGatewaySnippet(revealed)}
          />
        </UICard>
      )}

      {canWrite ? (
        <UIModal
          open={registerOpen}
          title={t('admin.apps.createButton', undefined, 'Register app')}
          onCancel={() => { setRegisterOpen(false); setError(null); }}
          footer={[
            <UIButton key="cancel" onClick={() => { setRegisterOpen(false); setError(null); }}>
              {t('common.cancel', undefined, 'Cancel')}
            </UIButton>,
            <UIButton
              key="submit"
              variant="primary"
              loading={creating}
              disabled={!name.trim() || selectedCaps.size === 0}
              onClick={() => { void handleCreate(); }}
            >
              {creating
                ? t('admin.apps.creatingButton', undefined, 'Registering…')
                : t('admin.apps.createButton', undefined, 'Register app')}
            </UIButton>,
          ]}
        >
          <div className={styles.tokenFormGrid}>
            <div className={styles.tokenFormSpanFull}>
              <UIField label={t('admin.apps.nameLabel', undefined, 'App name')} htmlFor="platform-app-name" required>
                <UIInput
                  id="platform-app-name"
                  value={name}
                  onChange={setName}
                  maxLength={120}
                  placeholder={t('admin.apps.namePlaceholder', undefined, 'e.g. billing-worker')}
                />
              </UIField>
            </div>

            <UIField label={t('admin.apps.projectLabel', undefined, 'Project scope')} htmlFor="platform-app-project">
              <UISelect
                id="platform-app-project"
                style={{ width: '100%' }}
                value={projectId}
                onChange={(value) => setProjectId(String(value ?? ''))}
                options={[
                  { value: '', label: t('admin.apps.platformScopeTag', undefined, 'Platform-wide') },
                  ...(projects ?? []).map((proj) => ({ value: proj.id, label: proj.name ?? proj.id })),
                ]}
              />
            </UIField>

            <UIField label={t('admin.apps.ttlLabel', undefined, 'Token lifetime')} htmlFor="platform-app-ttl">
              <UISelect
                id="platform-app-ttl"
                style={{ width: '100%' }}
                value={ttlDays}
                onChange={(value) => setTtlDays(String(value ?? ''))}
                options={[
                  { value: '', label: t('admin.apps.ttlNever', undefined, 'No expiry') },
                  { value: '7', label: t('admin.apps.ttl7', undefined, '7 days') },
                  { value: '30', label: t('admin.apps.ttl30', undefined, '30 days') },
                  { value: '90', label: t('admin.apps.ttl90', undefined, '90 days') },
                  { value: '365', label: t('admin.apps.ttl365', undefined, '365 days') },
                ]}
              />
            </UIField>

            <div className={styles.tokenFormSpanFull}>
              <UIField
                label={t('admin.apps.capabilitiesLabel', undefined, 'Platform capabilities')}
                required
              >
                <div className={styles.tokenFormGrid}>
                  {CAPABILITY_KEYS.map((cap) => {
                    const meta = capabilityMeta[cap];
                    return (
                      <UICheckbox
                        key={cap}
                        checked={selectedCaps.has(cap)}
                        onChange={(checked) => toggleCapability(cap, checked)}
                      >
                        <span>{meta.label}</span>
                        <span className={styles.tokenExpiry}> — {meta.description}</span>
                      </UICheckbox>
                    );
                  })}
                </div>
              </UIField>
            </div>
          </div>
        </UIModal>
      ) : (
        <UIAlert
          variant="info"
          showIcon
          message={t(
            'admin.apps.readOnlyNotice',
            undefined,
            'Read-only access. You need platform-settings:write permission to register or revoke platform apps.',
          )}
        />
      )}

      <h2 className={styles.sectionHeading}>
        {t('admin.apps.sectionHeading', undefined, 'Registered apps')}
      </h2>

      <div className={styles.panel}>
        {apps.length === 0 ? (
          <div className={styles.emptyPanel}>
            <UIEmptyState
              title={t('admin.apps.emptyTitle', undefined, 'No platform apps')}
              description={t(
                'admin.apps.emptyDescription',
                undefined,
                'Register an app above to mint a scoped kbl_app_* credential.',
              )}
            />
          </div>
        ) : (
          <ul className={styles.tokenList}>
            {apps.map((app) => {
              const caps = listGrantedCapabilities(app.manifestPermissions);
              const isRevoked = app.revokedAt !== undefined;
              const isExpired = !isRevoked && app.expiresAt !== undefined && app.expiresAt <= Date.now();
              const scopeLabel = app.projectId === '_platform'
                ? t('admin.apps.platformScopeTag', undefined, 'Platform-wide')
                : (projectNameById.get(app.projectId) ?? app.projectId);
              const capLabels = caps.map((cap) =>
                (cap in capabilityMeta ? capabilityMeta[cap as PlatformCapability].label : cap),
              );
              const visibleCaps = capLabels.slice(0, 3);
              const hiddenCapCount = Math.max(0, capLabels.length - visibleCaps.length);
              return (
                <li key={app.appId} className={styles.tokenRow}>
                  <div className={styles.tokenRowMeta}>
                    <div className={styles.tokenRowTop}>
                      <span className={isRevoked ? styles.tokenNameMuted : styles.tokenName}>{app.name}</span>
                      {isRevoked ? (
                        <UIStatusMark tone="error" label={t('admin.apps.statusRevoked', undefined, 'Revoked')} muted />
                      ) : isExpired ? (
                        <UIStatusMark tone="warning" label={t('admin.apps.statusExpired', undefined, 'Expired')} />
                      ) : (
                        <UIStatusMark tone="success" label={t('admin.apps.statusActive', undefined, 'Active')} />
                      )}
                    </div>
                    <div className={styles.tokenSummary}>
                      <span className={styles.tokenScope}>{scopeLabel}</span>
                      {capLabels.length > 0 && (
                        <>
                          <span className={styles.tokenDot} aria-hidden="true">·</span>
                          <span>{visibleCaps.join(', ')}</span>
                          {hiddenCapCount > 0 && (
                            <UITooltip title={capLabels.join(', ')}>
                              <span
                                className={styles.tokenCapsOverflow}
                                tabIndex={0}
                              >
                                +{hiddenCapCount}
                              </span>
                            </UITooltip>
                          )}
                        </>
                      )}
                    </div>
                    <span className={styles.tokenExpiry}>
                      {t('admin.apps.issuedLabel', undefined, 'issued')}{' '}
                      <UITimestamp value={app.issuedAt} mode="compact" />
                      {' · '}
                      {app.expiresAt ? (
                        <>
                          {t('admin.apps.expiresLabel', undefined, 'expires')}{' '}
                          <UITimestamp value={app.expiresAt} mode="compact" />
                        </>
                      ) : (
                        t('admin.apps.noExpiry', undefined, 'no expiry')
                      )}
                      {' · '}
                      <UITooltip title={app.appId}>
                        <code style={{ fontSize: 11.5 }}>{app.appId.slice(0, 12)}…</code>
                      </UITooltip>
                    </span>
                  </div>
                  {!isRevoked && !isExpired && canWrite && (
                    <div className={styles.tokenRowActions}>
                      <UIButton size="small" variant="text" danger onClick={() => setRevokeTarget(app)}>
                        {t('admin.apps.revoke', undefined, 'Revoke')}
                      </UIButton>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <UIConfirmModal
        open={revokeTarget !== null}
        title={revokeTarget
          ? t('admin.apps.confirmRevokeTitle', { name: revokeTarget.name }, 'Revoke "{name}"?')
          : t('admin.apps.confirmRevokeFallbackTitle', undefined, 'Revoke platform app?')}
        description={t(
          'admin.apps.confirmRevokeDescription',
          undefined,
          'Services using this app token will immediately lose access to Gateway platform endpoints.',
        )}
        confirmLabel={t('admin.apps.revoke', undefined, 'Revoke')}
        danger
        loading={revoking}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={confirmRevoke}
      />
    </UIPage>
  );
}

export function AdminPlatformAppsPage() {
  const { t } = useLocale();
  const auth = useAuth();
  const access = getStudioAccess(auth);

  if (access.isMachine) {
    const isLocal = auth.status === 'authenticated' && (
      auth.user.namespaceId === 'local' || auth.user.accessMode === 'local'
    );
    return (
      <UIPage width="narrow">
        <UIPageHeader
          title={t('admin.apps.title', undefined, 'Platform apps')}
          description={t(
            'admin.apps.description',
            undefined,
            'Register machine applications with scoped platform capabilities and manage their credentials.',
          )}
        />
        <section className={`${styles.panel} ${styles.noticePanel}`}>
          <div className={styles.noticeHeader}>
            <UIIcon name="lock" size="sm" />
            <h2 className={styles.noticeTitle}>
              {isLocal
                ? t('admin.apps.securedModeTitle', undefined, 'Secured mode required')
                : t('admin.apps.humanAccountTitle', undefined, 'Human account required')}
            </h2>
          </div>
          <p className={styles.noticeDescription}>
            {isLocal
              ? t(
                  'admin.apps.securedModeDescription',
                  undefined,
                  'Platform apps issue scoped credentials for external services calling Gateway endpoints. Secured mode is required so app ownership, revocation, and audit history are tied to verified user accounts.',
                )
              : t(
                  'admin.apps.humanAccountDescription',
                  undefined,
                  'Sign in with a human administrator account to register or revoke platform apps and manage their credentials.',
                )}
          </p>
        </section>
      </UIPage>
    );
  }

  return <PlatformAppsContent />;
}
