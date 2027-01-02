/**
 * @module @kb-labs/studio-app/components/auth/provisioning-tab
 *
 * Provisioning settings tab (`S-506.6`): 2-column settings layout for
 * invite-only vs JIT, allowed domains, required groups, default org role,
 * and guarded `autoRedirectSso`.
 */

import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIButton,
  UIField,
  UIInput,
  UISegmented,
  UISelect,
  UISkeleton,
  UISwitch,
  UIText,
} from '@kb-labs/studio-ui-kit';
import {
  useAdminProvisioningQuery,
  useAdminRolesQuery,
  useUpdateProvisioningMutation,
} from '@/auth/use-auth-queries';
import {
  extractGatewayError,
  isConfigConflictError,
  isOwnerStepUpRequiredError,
  type AdminAuthProviderView,
  type ProvisioningMode,
} from '@/auth/auth-admin-client';
import pageStyles from '@/pages/admin-authentication-page.module.css';

interface RoleOptionRecord {
  roleId: string;
  slug?: string;
  title?: string;
  scope?: string;
}

export interface ProvisioningTabProps {
  providers: readonly AdminAuthProviderView[];
  canManage: boolean;
  stepUpVerifiedTick?: number;
  onStepUpRequired: (pending: { kind: 'provisioning'; draft: Record<string, unknown> }) => void;
  restoredDraft?: Record<string, unknown> | null;
  onDraftConsumed?: () => void;
}

export function ProvisioningTab({
  providers,
  canManage,
  stepUpVerifiedTick = 0,
  onStepUpRequired,
  restoredDraft,
  onDraftConsumed,
}: ProvisioningTabProps) {
  const { t } = useLocale();
  const provQuery = useAdminProvisioningQuery(true);
  const rolesQuery = useAdminRolesQuery<RoleOptionRecord>(true);
  const updateMutation = useUpdateProvisioningMutation();

  const [mode, setMode] = React.useState<ProvisioningMode>('invite-only');
  const [allowedDomainsText, setAllowedDomainsText] = React.useState('');
  const [requiredGroupsText, setRequiredGroupsText] = React.useState('');
  const [defaultOrgRoleId, setDefaultOrgRoleId] = React.useState('org-member');
  const [autoRedirectSso, setAutoRedirectSso] = React.useState(false);
  const [savedMsg, setSavedMsg] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [pendingSaveAfterStepUp, setPendingSaveAfterStepUp] = React.useState(false);

  const hydratedOnceRef = React.useRef(false);
  const draftRestoredRef = React.useRef(false);
  const lastStepUpTickRef = React.useRef(stepUpVerifiedTick);

  const applyServerSettings = React.useCallback(
    (settings: NonNullable<typeof provQuery.data>['settings']) => {
      setMode(settings.provisioning.mode);
      setAllowedDomainsText((settings.provisioning.allowedDomains ?? []).join(', '));
      setRequiredGroupsText((settings.provisioning.requiredGroups ?? []).join(', '));
      setDefaultOrgRoleId(settings.provisioning.defaultOrgRoleId ?? 'org-member');
      setAutoRedirectSso(Boolean(settings.autoRedirectSso));
    },
    [],
  );

  React.useEffect(() => {
    const settings = provQuery.data?.settings;
    if (!settings || hydratedOnceRef.current || draftRestoredRef.current || restoredDraft) {
      return;
    }
    hydratedOnceRef.current = true;
    applyServerSettings(settings);
  }, [provQuery.data, restoredDraft, applyServerSettings]);

  React.useEffect(() => {
    if (!restoredDraft) {
      return;
    }
    draftRestoredRef.current = true;
    hydratedOnceRef.current = true;
    if (restoredDraft.mode === 'jit' || restoredDraft.mode === 'invite-only') {
      setMode(restoredDraft.mode);
    }
    if (typeof restoredDraft.allowedDomainsText === 'string') {
      setAllowedDomainsText(restoredDraft.allowedDomainsText);
    }
    if (typeof restoredDraft.requiredGroupsText === 'string') {
      setRequiredGroupsText(restoredDraft.requiredGroupsText);
    }
    if (typeof restoredDraft.defaultOrgRoleId === 'string') {
      setDefaultOrgRoleId(restoredDraft.defaultOrgRoleId);
    }
    if (typeof restoredDraft.autoRedirectSso === 'boolean') {
      setAutoRedirectSso(restoredDraft.autoRedirectSso);
    }
    onDraftConsumed?.();
  }, [restoredDraft, onDraftConsumed]);

  const emailPasswordEnabled = providers.some((p) => p.id === 'email-password' && p.enabled);
  const operationalRedirects = providers.filter(
    (p) => p.id !== 'email-password' && p.enabled && p.operationalState === 'operational',
  );
  const canEnableAutoRedirect = !emailPasswordEnabled && operationalRedirects.length === 1;

  const orgRoles = React.useMemo(
    () =>
      (rolesQuery.data ?? [])
        .filter((r) => !r.scope || r.scope === 'organization')
        .filter((r) => r.roleId !== 'system-owner' && r.roleId !== 'org-admin')
        .map((r) => ({ label: r.title ?? r.slug ?? r.roleId, value: r.roleId })),
    [rolesQuery.data],
  );

  const handleSave = React.useCallback(async () => {
    if (!provQuery.data) return;
    setError(null);
    setSavedMsg(null);
    const allowedDomains = allowedDomainsText
      .split(/[\s,]+/)
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean);
    const requiredGroups = requiredGroupsText
      .split(/[\n,]+/)
      .map((g) => g.trim())
      .filter(Boolean);

    try {
      await updateMutation.mutateAsync({
        expectedRevision: provQuery.data.configRevision,
        provisioning: {
          mode,
          ...(mode === 'jit'
            ? {
                allowedDomains,
                requiredGroups,
                defaultOrgRoleId,
              }
            : {}),
        },
        autoRedirectSso: canEnableAutoRedirect ? autoRedirectSso : false,
      });
      setPendingSaveAfterStepUp(false);
      setSavedMsg(t('admin.auth.provisioning.saved', undefined, 'Provisioning settings saved.'));
    } catch (err) {
      if (isOwnerStepUpRequiredError(err)) {
        setPendingSaveAfterStepUp(true);
        onStepUpRequired({
          kind: 'provisioning',
          draft: {
            mode,
            allowedDomainsText,
            requiredGroupsText,
            defaultOrgRoleId,
            autoRedirectSso,
          },
        });
        return;
      }
      if (isConfigConflictError(err)) {
        const fresh = await provQuery.refetch();
        if (fresh.data?.settings) {
          applyServerSettings(fresh.data.settings);
        }
        setError(
          t(
            'admin.auth.errors.configConflict',
            undefined,
            'Configuration changed in another session. Latest revision loaded — review and save again.',
          ),
        );
        return;
      }
      setError(
        extractGatewayError(err).message ??
          t('admin.auth.provisioning.saveError', undefined, 'Failed to save provisioning settings.'),
      );
    }
  }, [
    allowedDomainsText,
    applyServerSettings,
    autoRedirectSso,
    canEnableAutoRedirect,
    defaultOrgRoleId,
    mode,
    onStepUpRequired,
    provQuery,
    requiredGroupsText,
    t,
    updateMutation,
  ]);

  React.useEffect(() => {
    if (stepUpVerifiedTick === lastStepUpTickRef.current) {
      return;
    }
    lastStepUpTickRef.current = stepUpVerifiedTick;
    if (pendingSaveAfterStepUp) {
      setPendingSaveAfterStepUp(false);
      void handleSave();
    }
  }, [stepUpVerifiedTick, pendingSaveAfterStepUp, handleSave]);

  if (provQuery.isLoading) {
    return (
      <div className={`${pageStyles.panel} ${pageStyles.panelPadded}`}>
        <UISkeleton active lines={4} />
      </div>
    );
  }

  if (provQuery.isError) {
    return (
      <UIAlert
        variant="error"
        showIcon
        message={t('admin.auth.provisioning.loadError', undefined, 'Failed to load provisioning settings.')}
      />
    );
  }

  return (
    <div className={pageStyles.sectionStack}>
      {error && <UIAlert variant="error" showIcon message={error} />}
      {savedMsg && <UIAlert variant="success" showIcon message={savedMsg} />}

      <div className={pageStyles.settingsPanel}>
        {/* ── Row 1: Account Provisioning Mode & JIT Rules ──────────────── */}
        <div className={pageStyles.settingsSplitRow}>
          <div className={pageStyles.settingsSplitInfo}>
            <h2 className={pageStyles.settingsSplitTitle}>
              {t('admin.auth.provisioning.modeLabel', undefined, 'Account provisioning mode')}
            </h2>
            <p className={pageStyles.settingsSplitDesc}>
              {t(
                'admin.auth.provisioning.sectionDescription',
                undefined,
                'Control whether first-time external SSO users require a pre-issued invitation or are created automatically when domain and group checks pass.',
              )}
            </p>
          </div>

          <div className={pageStyles.settingsSplitControls}>
            <UIField
              hint={
                mode === 'invite-only'
                  ? t(
                      'admin.auth.provisioning.inviteOnlyHint',
                      undefined,
                      'New users must receive an explicit invite before signing in via SSO or password.',
                    )
                  : t(
                      'admin.auth.provisioning.jitHint',
                      undefined,
                      'First-time SSO users matching allowed domains and groups are created automatically.',
                    )
              }
            >
              <UISegmented
                value={mode}
                disabled={!canManage}
                onChange={(v) => setMode(v as ProvisioningMode)}
                options={[
                  {
                    label: t('admin.auth.provisioning.inviteOnly', undefined, 'Invite-only'),
                    value: 'invite-only',
                  },
                  {
                    label: t('admin.auth.provisioning.jit', undefined, 'Just-in-time (JIT)'),
                    value: 'jit',
                  },
                ]}
              />
            </UIField>

            {mode === 'jit' && (
              <>
                <div className={pageStyles.settingsGridTwoCol}>
                  <UIField
                    label={t('admin.auth.provisioning.allowedDomains', undefined, 'Allowed email domains')}
                    htmlFor="prov-allowed-domains"
                    hint={t(
                      'admin.auth.provisioning.allowedDomainsHint',
                      undefined,
                      'Comma-separated domains, e.g. acme.com. Leave empty to allow any verified domain.',
                    )}
                  >
                    <UIInput
                      id="prov-allowed-domains"
                      value={allowedDomainsText}
                      disabled={!canManage}
                      placeholder="acme.com, engineering.acme.com"
                      onChange={(v) => setAllowedDomainsText(v)}
                    />
                  </UIField>

                  <UIField
                    label={t('admin.auth.provisioning.requiredGroups', undefined, 'Required IdP groups')}
                    htmlFor="prov-required-groups"
                    hint={t(
                      'admin.auth.provisioning.requiredGroupsHint',
                      undefined,
                      'Optional comma-separated groups. User must hold at least one to join.',
                    )}
                  >
                    <UIInput
                      id="prov-required-groups"
                      value={requiredGroupsText}
                      disabled={!canManage}
                      placeholder="engineering, platform-users"
                      onChange={(v) => setRequiredGroupsText(v)}
                    />
                  </UIField>
                </div>

                <UIField
                  label={t('admin.auth.provisioning.defaultRole', undefined, 'Default organization role')}
                  hint={t(
                    'admin.auth.provisioning.defaultRoleHint',
                    undefined,
                    'Base non-administrative role granted to newly JIT-provisioned members.',
                  )}
                >
                  <UISelect
                    fullWidth
                    value={defaultOrgRoleId}
                    disabled={!canManage}
                    onChange={(v) => setDefaultOrgRoleId(String(v))}
                    options={
                      orgRoles.length > 0
                        ? orgRoles
                        : [{ label: 'Organization Member', value: 'org-member' }]
                    }
                  />
                </UIField>
              </>
            )}
          </div>
        </div>

        {/* ── Row 2: Login Screen Redirect Policy ───────────────────────── */}
        <div className={pageStyles.settingsSplitRow}>
          <div className={pageStyles.settingsSplitInfo}>
            <h2 className={pageStyles.settingsSplitTitle}>
              {t('admin.auth.provisioning.loginBehaviorTitle', undefined, 'Sign-in screen behavior')}
            </h2>
            <p className={pageStyles.settingsSplitDesc}>
              {t(
                'admin.auth.provisioning.loginBehaviorDesc',
                undefined,
                'Optionally skip the Studio login screen and send unauthenticated visitors straight to your corporate IdP.',
              )}
            </p>
          </div>

          <div className={pageStyles.settingsSplitControls}>
            <div className={pageStyles.inlineToggleBox}>
              <div style={{ minWidth: 0 }}>
                <UIText weight="medium" size="sm">
                  {t(
                    'admin.auth.provisioning.autoRedirectLabel',
                    undefined,
                    'Auto-redirect login page to SSO',
                  )}
                </UIText>
                <UIText as="p" size="xs" color="secondary" mb={0}>
                  {canEnableAutoRedirect
                    ? t(
                        'admin.auth.provisioning.autoRedirectReady',
                        { provider: operationalRedirects[0]!.displayName },
                        'Anonymous visitors will be redirected directly to {provider}. Add ?noAutoSso=1 to bypass.',
                      )
                    : t(
                        'admin.auth.provisioning.autoRedirectDisabledHint',
                        undefined,
                        'Available only when Email & Password is disabled and exactly one operational SSO provider is active.',
                      )}
                </UIText>
              </div>
              <UISwitch
                checked={autoRedirectSso && canEnableAutoRedirect}
                disabled={!canManage || !canEnableAutoRedirect}
                onChange={(checked) => setAutoRedirectSso(checked)}
                aria-label={t(
                  'admin.auth.provisioning.autoRedirectLabel',
                  undefined,
                  'Auto-redirect login page to SSO',
                )}
              />
            </div>
          </div>
        </div>

        {canManage && (
          <div className={pageStyles.settingsFooter}>
            <UIButton
              variant="primary"
              loading={updateMutation.isPending}
              onClick={() => {
                void handleSave();
              }}
            >
              {t('admin.auth.provisioning.save', undefined, 'Save provisioning')}
            </UIButton>
          </div>
        )}
      </div>
    </div>
  );
}
