/**
 * @module @kb-labs/studio-app/pages/admin-authentication-page
 *
 * Organization-global Authentication administration page (`/admin/authentication`, `S-507`):
 * - Single hairline header with integrated URL-synced `UITabs` (`?tab=providers|provisioning|mappings`)
 * - In `local` solo mode: honest secured-mode explanation with zero `/api/v1/admin/auth/*` calls (`S-362.3`)
 * - Read-only view for `org-admin` (no provider/provisioning mutation CTAs)
 * - Full Owner CRUD + step-up reauthentication + automatic pending-action resume + custom `IAuthAdapter` inspector
 */

import * as React from 'react';
import { useSearchParams } from 'react-router-dom';
import { MEDIA_QUERIES } from '@kb-labs/studio-ui-core';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIButton,
  UIEmptyState,
  UIIcon,
  UIPage,
  UIPageHeader,
  UISkeletonTable,
  UIStatusBadge,
  UISwitch,
  UITable,
  UITabs,
  UITag,
  UIText,
} from '@kb-labs/studio-ui-kit';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import {
  useAdminAuthProvidersQuery,
  useUpdateAuthProviderMutation,
} from '@/auth/use-auth-queries';
import {
  extractGatewayError,
  isConfigConflictError,
  isOwnerStepUpRequiredError,
  type AdminAuthProviderView,
} from '@/auth/auth-admin-client';
import { OidcProviderDrawer } from '@/components/auth/oidc-provider-drawer';
import {
  OwnerStepUpModal,
  clearPendingAuthDraft,
  loadPendingAuthDraft,
  type PendingAuthDraft,
} from '@/components/auth/owner-step-up-modal';
import { ProvisioningTab } from '@/components/auth/provisioning-tab';
import { IdpMappingsTab } from '@/components/auth/idp-mappings-tab';
import styles from './admin-authentication-page.module.css';

function useIsMobileViewport(): boolean {
  const [mobile, setMobile] = React.useState(false);
  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia(MEDIA_QUERIES.mobile);
    const update = () => setMobile(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return mobile;
}

function providerStatusBadge(provider: AdminAuthProviderView): {
  status: string;
  labelKey: string;
  fallback: string;
} {
  if (provider.conflict) {
    return { status: 'error', labelKey: 'admin.auth.status.quarantined', fallback: 'Quarantined' };
  }
  if (!provider.enabled) {
    return { status: 'disabled', labelKey: 'admin.auth.status.disabled', fallback: 'Disabled' };
  }
  if (provider.operationalState === 'operational') {
    return { status: 'active', labelKey: 'admin.auth.status.operational', fallback: 'Operational' };
  }
  if (provider.operationalState === 'indeterminate') {
    return { status: 'warning', labelKey: 'admin.auth.status.indeterminate', fallback: 'Indeterminate' };
  }
  return { status: 'error', labelKey: 'admin.auth.status.unreachable', fallback: 'Unreachable' };
}

function sourceLabel(
  source: AdminAuthProviderView['source'],
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
): string {
  if (source === 'config') return t('admin.auth.source.config', undefined, 'Config file');
  if (source === 'builtin') return t('admin.auth.source.builtin', undefined, 'Built-in');
  return t('admin.auth.source.ui', undefined, 'Platform UI');
}

function formatProviderTypeBadge(
  provider: AdminAuthProviderView,
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
): string {
  if (provider.type === 'oidc') {
    if (provider.preset === 'keycloak') return 'Keycloak · OIDC';
    if (provider.preset === 'google') return 'Google · OIDC';
    return 'OIDC';
  }
  return t('admin.auth.type.customAdapter', undefined, 'Custom adapter');
}

export function AdminAuthenticationPage() {
  const { t } = useLocale();
  const auth = useAuth();
  const access = getStudioAccess(auth);
  const isMobile = useIsMobileViewport();
  const isLocal = Boolean(access.isLocalOperator);
  const canManage = Boolean(access.canManageAuthProviders);
  const canManageMappings = Boolean(access.canManageIdpMappings);

  const providersQuery = useAdminAuthProvidersQuery(!isLocal);
  const updateProviderMutation = useUpdateAuthProviderMutation();
  const [searchParams, setSearchParams] = useSearchParams();

  const [activeTab, setActiveTab] = React.useState(() => {
    const tab = searchParams.get('tab');
    return tab === 'provisioning' || tab === 'mappings' ? tab : 'providers';
  });
  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [editingProvider, setEditingProvider] = React.useState<AdminAuthProviderView | null>(null);
  const [restoredOidcDraft, setRestoredOidcDraft] = React.useState<Record<string, unknown> | null>(null);
  const [restoredProvDraft, setRestoredProvDraft] = React.useState<Record<string, unknown> | null>(null);
  const [restoredNotice, setRestoredNotice] = React.useState(false);

  const [stepUpOpen, setStepUpOpen] = React.useState(false);
  const [stepUpVerifiedTick, setStepUpVerifiedTick] = React.useState(0);
  const [pendingStepUpDraft, setPendingStepUpDraft] = React.useState<{
    kind: PendingAuthDraft['kind'];
    providerId?: string;
    draft: Record<string, unknown>;
  } | null>(null);
  const [pageError, setPageError] = React.useState<string | null>(null);
  const [togglingPassword, setTogglingPassword] = React.useState(false);
  const pendingDraftCheckedRef = React.useRef(false);

  const data = providersQuery.data;
  const allProviders = data?.providers ?? [];
  const passwordProvider = allProviders.find((p) => p.id === 'email-password');
  const externalProviders = allProviders.filter((p) => p.id !== 'email-password');

  // Restore non-secret draft after SSO step-up redirect (`S-507.7`).
  React.useEffect(() => {
    if (isLocal || !data || pendingDraftCheckedRef.current) {
      return;
    }
    pendingDraftCheckedRef.current = true;
    const saved = loadPendingAuthDraft();
    if (!saved) {
      return;
    }
    clearPendingAuthDraft();
    setRestoredNotice(true);
    if (saved.kind === 'oidc-create') {
      setEditingProvider(null);
      setRestoredOidcDraft(saved.draft);
      setActiveTab('providers');
      setDrawerOpen(true);
    } else if (saved.kind === 'oidc-edit' && saved.providerId) {
      const target = allProviders.find((p) => p.id === saved.providerId) ?? null;
      if (target) {
        setEditingProvider(target);
        setRestoredOidcDraft(saved.draft);
        setActiveTab('providers');
        setDrawerOpen(true);
      }
    } else if (saved.kind === 'provisioning') {
      setRestoredProvDraft(saved.draft);
      setActiveTab('provisioning');
      setSearchParams({ tab: 'provisioning' }, { replace: true });
    }
  }, [isLocal, data, allProviders, setSearchParams]);

  // Honest local solo mode explanation — ZERO `/api/v1/admin/auth/*` requests (`S-362.3`).
  if (isLocal) {
    return (
      <UIPage>
        <UIPageHeader
          title={t('admin.auth.title', undefined, 'Authentication')}
          description={t(
            'admin.auth.subtitle',
            undefined,
            'Configure sign-in methods, SSO providers, account provisioning, and IdP group mappings.',
          )}
        />
        <div className={`${styles.panel} ${styles.panelPadded}`}>
          <div className={styles.localCard} data-testid="auth-local-mode-card">
            <UIText as="h2" size="lg" weight="semibold" mb={0}>
              {t('admin.auth.localMode.title', undefined, 'Local solo mode active')}
            </UIText>
            <UIText as="p" size="sm" color="secondary" mb={0}>
              {t(
                'admin.auth.localMode.description',
                undefined,
                'Authentication providers, SSO, provisioning policies, and IdP group mappings apply only when the Gateway runs in secured mode (access.mode = "secured").',
              )}
            </UIText>
          </div>
        </div>
      </UIPage>
    );
  }

  const ownerStepUpUntil =
    auth.status === 'authenticated' && typeof auth.user.ownerStepUpUntil === 'number'
      ? auth.user.ownerStepUpUntil
      : null;
  const now = Date.now();
  const isStepUpActive = ownerStepUpUntil !== null && ownerStepUpUntil > now;
  const remainingMinutes = isStepUpActive
    ? Math.max(1, Math.ceil((ownerStepUpUntil - now) / 60_000))
    : 0;

  const ssoStepUpProviders = externalProviders
    .filter(
      (p) =>
        (p.type === 'oidc' || p.kind === 'redirect') &&
        p.enabled &&
        p.operationalState === 'operational',
    )
    .map((p) => ({ id: p.id, label: p.displayName }));

  const openCreateDrawer = () => {
    setEditingProvider(null);
    setRestoredOidcDraft(null);
    setDrawerOpen(true);
  };

  const openEditDrawer = (provider: AdminAuthProviderView) => {
    setEditingProvider(provider);
    setRestoredOidcDraft(null);
    setDrawerOpen(true);
  };

  const handleTogglePassword = async (nextEnabled: boolean) => {
    if (!data || !canManage) return;
    setPageError(null);
    setTogglingPassword(true);
    try {
      await updateProviderMutation.mutateAsync({
        providerId: 'email-password',
        payload: {
          expectedRevision: data.configRevision,
          enabled: nextEnabled,
        },
      });
    } catch (err) {
      if (isOwnerStepUpRequiredError(err)) {
        setPendingStepUpDraft({
          kind: 'toggle-provider',
          providerId: 'email-password',
          draft: { enabled: nextEnabled },
        });
        setStepUpOpen(true);
        return;
      }
      if (isConfigConflictError(err)) {
        await providersQuery.refetch();
        setPageError(
          t(
            'admin.auth.errors.configConflict',
            undefined,
            'Configuration changed in another session. Latest revision loaded — review and save again.',
          ),
        );
        return;
      }
      setPageError(
        extractGatewayError(err).message ??
          t('admin.auth.errors.togglePasswordFailed', undefined, 'Could not update Email & Password status.'),
      );
    } finally {
      setTogglingPassword(false);
    }
  };

  const degradedProviders = externalProviders.filter(
    (p) => p.enabled && p.operationalState !== 'operational',
  );

  const renderProvidersTab = () => {
    if (providersQuery.isLoading) {
      return (
        <div className={`${styles.panel} ${styles.panelPadded}`}>
          <UISkeletonTable rows={4} />
        </div>
      );
    }

    if (providersQuery.isError || !data) {
      return (
        <UIAlert
          variant="error"
          showIcon
          message={t('admin.auth.errors.loadFailed', undefined, 'Failed to load authentication providers.')}
          action={
            <UIButton size="small" onClick={() => void providersQuery.refetch()}>
              {t('common.retry', undefined, 'Retry')}
            </UIButton>
          }
        />
      );
    }

    const passwordEnabled = Boolean(passwordProvider?.enabled);
    const passwordReadOnly = !canManage || passwordProvider?.source === 'config';

    return (
      <div className={styles.sectionStack}>
        {data.persistenceWarning && (
          <UIAlert variant="warning" showIcon message={data.persistenceWarning} />
        )}
        {degradedProviders.length > 0 && (
          <UIAlert
            variant="warning"
            showIcon
            message={t(
              'admin.auth.warnings.degradedProviders',
              { count: degradedProviders.length },
              '{count} active SSO provider(s) cannot currently be verified.',
            )}
          />
        )}
        {restoredNotice && (
          <UIAlert
            variant="info"
            showIcon
            closable
            onClose={() => setRestoredNotice(false)}
            message={t(
              'admin.auth.warnings.draftRestored',
              undefined,
              'Your non-secret draft was restored after verification. Re-enter any secret if needed and click Save.',
            )}
          />
        )}
        {pageError && (
          <UIAlert
            variant="error"
            showIcon
            closable
            onClose={() => setPageError(null)}
            message={pageError}
          />
        )}

        <div className={styles.groupBlock}>
          <div className={styles.groupHeader}>
            <h2 className={styles.groupTitle}>
              {t('admin.auth.builtinSectionTitle', undefined, 'Built-in credentials')}
            </h2>
          </div>
          <div className={styles.panel}>
            <div className={styles.passwordRow}>
              <div className={styles.providerMeta}>
                <div className={styles.providerTitleLine}>
                  <UIText weight="semibold" size="sm">
                    {t('admin.auth.emailPassword.title', undefined, 'Email & Password')}
                  </UIText>
                  <UITag>{sourceLabel(passwordProvider?.source ?? 'builtin', t)}</UITag>
                </div>
                <UIText size="xs" color="secondary">
                  {passwordEnabled && !data.canDisablePassword
                    ? t(
                        'admin.auth.emailPassword.lockoutHint',
                        undefined,
                        'Cannot be disabled until the owner has another operational SSO sign-in method linked.',
                      )
                    : t(
                        'admin.auth.emailPassword.description',
                        undefined,
                        'Local credential sign-in stored in the platform database.',
                      )}
                </UIText>
              </div>
              <UISwitch
                checked={passwordEnabled}
                loading={togglingPassword}
                disabled={passwordReadOnly || (passwordEnabled && !data.canDisablePassword)}
                onChange={(checked) => {
                  void handleTogglePassword(checked);
                }}
                aria-label={t('admin.auth.emailPassword.title', undefined, 'Email & Password')}
              />
            </div>
          </div>
        </div>

        <div className={styles.groupBlock}>
          <div className={styles.groupHeader}>
            <h2 className={styles.groupTitle}>
              {t('admin.auth.externalSectionTitle', undefined, 'Identity providers & custom adapters')}
            </h2>
          </div>

          {externalProviders.length === 0 ? (
            <div className={`${styles.panel} ${styles.panelPadded}`}>
              <UIEmptyState
                title={t('admin.auth.empty.title', undefined, 'No external SSO providers configured')}
                description={t(
                  'admin.auth.empty.description',
                  undefined,
                  'Connect Keycloak, Google, any OpenID Connect provider, or a custom IAuthAdapter package.',
                )}
                action={
                  canManage ? (
                    <UIButton
                      variant="primary"
                      icon={<UIIcon name="plus" size="sm" />}
                      onClick={openCreateDrawer}
                    >
                      {t('admin.auth.addOidc', undefined, 'Add OIDC provider')}
                    </UIButton>
                  ) : undefined
                }
              />
            </div>
          ) : isMobile ? (
            <div className={styles.mobileInsetList}>
              {externalProviders.map((provider) => {
                const badge = providerStatusBadge(provider);
                const endpoint = provider.issuer ?? provider.issuerOrDirectoryId;
                return (
                  <div
                    key={provider.id}
                    className={`${styles.mobileRow} ${styles.mobileRowClickable}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => openEditDrawer(provider)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        openEditDrawer(provider);
                      }
                    }}
                  >
                    <div className={styles.mobileCardHeader}>
                      <div className={styles.providerMeta}>
                        <UIText weight="semibold" size="sm">{provider.displayName}</UIText>
                        <span className={styles.providerId}>{provider.id}</span>
                      </div>
                      <UIStatusBadge
                        status={badge.status}
                        labels={{ [badge.status]: t(badge.labelKey, undefined, badge.fallback) }}
                      />
                    </div>
                    {endpoint && <span className={styles.endpointMono}>{endpoint}</span>}
                    <div className={styles.mobileCardMeta}>
                      <UITag>{formatProviderTypeBadge(provider, t)}</UITag>
                      <UITag>{sourceLabel(provider.source, t)}</UITag>
                      {provider.caCertConfigured && (
                        <UITag>{t('admin.auth.table.customCa', undefined, 'Custom CA')}</UITag>
                      )}
                    </div>
                    <div
                      className={styles.mobileCardActions}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <UIButton size="small" onClick={() => openEditDrawer(provider)}>
                        {canManage && provider.source !== 'config' && provider.type === 'oidc'
                          ? t('common.edit', undefined, 'Edit')
                          : t('admin.auth.view', undefined, 'View')}
                      </UIButton>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className={`${styles.panel} ${styles.clickableTable}`}>
              <UITable<AdminAuthProviderView>
                rowKey="id"
                dataSource={externalProviders}
                pagination={false}
                onRow={(row) => ({
                  onClick: () => openEditDrawer(row),
                })}
                columns={[
                  {
                    key: 'provider',
                    title: t('admin.auth.table.provider', undefined, 'Provider'),
                    render: (_v, row) => (
                      <div className={styles.providerMeta}>
                        <UIText weight="medium" size="sm">{row.displayName}</UIText>
                        <span className={styles.providerId}>{row.id}</span>
                      </div>
                    ),
                  },
                  {
                    key: 'type',
                    title: t('admin.auth.table.type', undefined, 'Type'),
                    render: (_v, row) => (
                      <div className={styles.endpointCell}>
                        <div>
                          <UITag>{formatProviderTypeBadge(row, t)}</UITag>
                        </div>
                        {row.type !== 'oidc' && (
                          <span className={styles.providerId}>{row.type}</span>
                        )}
                      </div>
                    ),
                  },
                  {
                    key: 'endpoint',
                    title: t('admin.auth.table.endpoint', undefined, 'Issuer / Directory'),
                    render: (_v, row) => {
                      const endpoint = row.issuer ?? row.issuerOrDirectoryId ?? '—';
                      return (
                        <div className={styles.endpointCell}>
                          <span className={styles.endpointMono} title={endpoint}>
                            {endpoint}
                          </span>
                          <div className={styles.endpointBadges}>
                            {row.caCertConfigured && (
                              <span className={styles.subtleMeta}>
                                {t('admin.auth.table.customCa', undefined, 'Custom CA')}
                              </span>
                            )}
                            {row.assurance?.allowVerifiedEmailLinking && (
                              <span className={styles.subtleMeta}>
                                {t('admin.auth.table.autoLink', undefined, 'Auto-link')}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    },
                  },
                  {
                    key: 'status',
                    title: t('admin.auth.table.status', undefined, 'Status'),
                    render: (_v, row) => {
                      const badge = providerStatusBadge(row);
                      return (
                        <UIStatusBadge
                          status={badge.status}
                          labels={{ [badge.status]: t(badge.labelKey, undefined, badge.fallback) }}
                        />
                      );
                    },
                  },
                  {
                    key: 'source',
                    title: t('admin.auth.table.source', undefined, 'Source'),
                    render: (_v, row) => <UITag>{sourceLabel(row.source, t)}</UITag>,
                  },
                  {
                    key: 'actions',
                    title: '',
                    align: 'right',
                    render: (_v, row) => (
                      <div
                        className={styles.rowActionCell}
                        onClick={(e) => {
                          e.stopPropagation();
                        }}
                      >
                        <UIButton size="small" onClick={() => openEditDrawer(row)}>
                          {canManage && row.source !== 'config' && row.type === 'oidc'
                            ? t('common.edit', undefined, 'Edit')
                            : t('admin.auth.view', undefined, 'View')}
                        </UIButton>
                      </div>
                    ),
                  },
                ]}
              />
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <UIPage>
      <UIPageHeader
        title={t('admin.auth.title', undefined, 'Authentication')}
        description={t(
          'admin.auth.subtitle',
          undefined,
          'Configure sign-in methods, SSO providers, account provisioning, and IdP group mappings.',
        )}
        actions={
          <div className={styles.headerActions}>
            {auth.status === 'authenticated' && auth.user.isOwner && (
              isStepUpActive ? (
                <span className={`${styles.stepUpChip} ${styles.stepUpChipVerified}`}>
                  <UIIcon name="shield-check" size="xs" />
                  {t('admin.auth.stepUp.verifiedMinutes', { minutes: remainingMinutes }, 'Verified · {minutes}m')}
                </span>
              ) : (
                <UIButton
                  size="small"
                  onClick={() => {
                    setPendingStepUpDraft(null);
                    setStepUpOpen(true);
                  }}
                >
                  {t('admin.auth.stepUp.verifyButton', undefined, 'Verify session')}
                </UIButton>
              )
            )}
            {canManage && activeTab === 'providers' && externalProviders.length > 0 && (
              <UIButton
                variant="primary"
                icon={<UIIcon name="plus" size="sm" />}
                onClick={openCreateDrawer}
              >
                {t('admin.auth.addOidc', undefined, 'Add OIDC provider')}
              </UIButton>
            )}
          </div>
        }
        tabs={
          <UITabs
            syncUrl="search"
            onChange={(key) => setActiveTab(key)}
            items={[
              {
                key: 'providers',
                label: t('admin.auth.tabs.providers', undefined, 'Providers'),
                children: renderProvidersTab(),
              },
              {
                key: 'provisioning',
                label: t('admin.auth.tabs.provisioning', undefined, 'Provisioning'),
                children: (
                  <ProvisioningTab
                    providers={allProviders}
                    canManage={canManage}
                    stepUpVerifiedTick={stepUpVerifiedTick}
                    restoredDraft={restoredProvDraft}
                    onDraftConsumed={() => setRestoredProvDraft(null)}
                    onStepUpRequired={(pending) => {
                      setPendingStepUpDraft(pending);
                      setStepUpOpen(true);
                    }}
                  />
                ),
              },
              ...(canManageMappings || access.canViewAuthProviders
                ? [
                    {
                      key: 'mappings',
                      label: t('admin.auth.tabs.mappings', undefined, 'Group mappings'),
                      children: (
                        <IdpMappingsTab
                          providers={allProviders}
                          canManage={canManageMappings}
                        />
                      ),
                    },
                  ]
                : []),
            ]}
          />
        }
      />

      <OidcProviderDrawer
        open={drawerOpen}
        provider={editingProvider}
        restoredDraft={restoredOidcDraft}
        configRevision={data?.configRevision ?? 1}
        canManage={canManage}
        stepUpVerifiedTick={stepUpVerifiedTick}
        onClose={() => {
          setDrawerOpen(false);
          setRestoredOidcDraft(null);
        }}
        onSaved={async () => {
          await providersQuery.refetch();
        }}
        onDeleted={async () => {
          await providersQuery.refetch();
        }}
        onConflict={async () => {
          await providersQuery.refetch();
        }}
        onStepUpRequired={(pending) => {
          setPendingStepUpDraft(pending);
          setStepUpOpen(true);
        }}
      />

      <OwnerStepUpModal
        open={stepUpOpen}
        onClose={() => setStepUpOpen(false)}
        onVerified={() => {
          setPageError(null);
          void providersQuery.refetch();
          if (pendingStepUpDraft?.kind === 'toggle-provider' && pendingStepUpDraft.providerId === 'email-password') {
            const desired = Boolean(pendingStepUpDraft.draft.enabled);
            setPendingStepUpDraft(null);
            void handleTogglePassword(desired);
          } else {
            setStepUpVerifiedTick((n) => n + 1);
          }
        }}
        returnPath={
          activeTab === 'providers'
            ? '/admin/authentication'
            : `/admin/authentication?tab=${encodeURIComponent(activeTab)}`
        }
        ssoProviders={ssoStepUpProviders}
        passwordEnabled={Boolean(passwordProvider?.enabled ?? true)}
        pendingDraft={pendingStepUpDraft}
      />
    </UIPage>
  );
}
