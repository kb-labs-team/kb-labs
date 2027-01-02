/**
 * @module @kb-labs/studio-app/components/auth/oidc-provider-drawer
 *
 * Slide-over drawer for:
 * 1. Creating, editing, testing, and deleting UI-managed OIDC identity providers (`S-507.4`, `S-507.5`).
 * 2. Inspecting declarative config-managed OIDC providers and custom `IAuthAdapter` packages (`S-398`, `S-507.6`).
 */

import * as React from 'react';
import { MEDIA_QUERIES } from '@kb-labs/studio-ui-core';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIButton,
  UIConfirmModal,
  UICopyButton,
  UIDrawer,
  UIField,
  UIIcon,
  UIInput,
  UIInputNumber,
  UIInputPassword,
  UIInputTextArea,
  UIKeyValueList,
  UISegmented,
  UISelect,
  UIStatusBadge,
  UIStatusMark,
  UISwitch,
  UITag,
  UIText,
} from '@kb-labs/studio-ui-kit';
import {
  authAdminClient,
  extractGatewayError,
  isConfigConflictError,
  isOwnerStepUpRequiredError,
  type AdminAuthProviderView,
  type CreateOidcProviderPayload,
  type OidcConnectionTestResponse,
  type OidcProviderPreset,
  type OidcSecretMutationInput,
  type OidcTokenAuthMethod,
  type OidcUserInfoMode,
  type UpdateAuthProviderPayload,
} from '@/auth/auth-admin-client';
import styles from './oidc-provider-drawer.module.css';

export type SecretMode = 'encrypted' | 'env' | 'none';
export type EditSecretMode = 'keep' | 'encrypted' | 'env' | 'clear';
export type CaCertMode = 'system' | 'keep' | 'custom';

export interface OidcProviderDraft {
  providerId: string;
  displayName: string;
  preset: OidcProviderPreset;
  enabled: boolean;
  issuer: string;
  clientId: string;
  secretMode: SecretMode | EditSecretMode;
  clientSecret: string;
  secretEnvVar: string;
  allowVerifiedEmailLinking: boolean;
  internalBackchannelUrl: string;
  allowInsecureInternalHttp: boolean;
  caCertMode: CaCertMode;
  caCertPem: string;
  tokenAuthMethod: OidcTokenAuthMethod;
  pkce: boolean;
  clockToleranceSec: number;
  scopesText: string;
  claimEmail: string;
  claimEmailVerified: string;
  claimDisplayName: string;
  claimUsername: string;
  claimGroups: string;
  fetchUserInfo: OidcUserInfoMode;
  allowUnverifiedEmail: boolean;
}

const PRESET_DEFAULTS: Record<OidcProviderPreset, Partial<OidcProviderDraft>> = {
  generic: {
    scopesText: 'openid email profile',
    claimEmail: 'email',
    claimEmailVerified: 'email_verified',
    claimDisplayName: 'name',
    claimUsername: 'preferred_username',
    claimGroups: 'groups',
    tokenAuthMethod: 'client_secret_post',
    fetchUserInfo: 'auto',
  },
  keycloak: {
    scopesText: 'openid email profile',
    claimEmail: 'email',
    claimEmailVerified: 'email_verified',
    claimDisplayName: 'name',
    claimUsername: 'preferred_username',
    claimGroups: 'realm_access.roles',
    tokenAuthMethod: 'client_secret_post',
    fetchUserInfo: 'auto',
  },
  google: {
    issuer: 'https://accounts.google.com',
    scopesText: 'openid email profile',
    claimEmail: 'email',
    claimEmailVerified: 'email_verified',
    claimDisplayName: 'name',
    claimUsername: 'email',
    claimGroups: '',
    tokenAuthMethod: 'client_secret_post',
    fetchUserInfo: 'auto',
  },
};

function makeEmptyDraft(): OidcProviderDraft {
  return {
    providerId: '',
    displayName: '',
    preset: 'generic',
    enabled: true,
    issuer: '',
    clientId: '',
    secretMode: 'encrypted',
    clientSecret: '',
    secretEnvVar: '',
    allowVerifiedEmailLinking: false,
    internalBackchannelUrl: '',
    allowInsecureInternalHttp: false,
    caCertMode: 'system',
    caCertPem: '',
    tokenAuthMethod: 'client_secret_post',
    pkce: true,
    clockToleranceSec: 60,
    scopesText: 'openid email profile',
    claimEmail: 'email',
    claimEmailVerified: 'email_verified',
    claimDisplayName: 'name',
    claimUsername: 'preferred_username',
    claimGroups: 'groups',
    fetchUserInfo: 'auto',
    allowUnverifiedEmail: false,
  };
}

function draftFromProvider(provider: AdminAuthProviderView): OidcProviderDraft {
  const cfg = provider.config ?? {};
  const claims = (cfg.claims && typeof cfg.claims === 'object'
    ? cfg.claims
    : {}) as Record<string, unknown>;
  const scopes = Array.isArray(cfg.scopes)
    ? cfg.scopes.filter((s): s is string => typeof s === 'string').join(' ')
    : 'openid email profile';
  const hasStoredCa = Boolean(provider.caCertConfigured || cfg.caCertPem);
  return {
    providerId: provider.id,
    displayName: provider.displayName,
    preset: provider.preset ?? 'generic',
    enabled: provider.enabled,
    issuer: typeof cfg.issuer === 'string' ? cfg.issuer : provider.issuer ?? '',
    clientId: typeof cfg.clientId === 'string' ? cfg.clientId : provider.clientId ?? '',
    secretMode: provider.secretConfigured ? 'keep' : 'clear',
    clientSecret: '',
    secretEnvVar: provider.secretEnvVar ?? '',
    allowVerifiedEmailLinking: Boolean(provider.assurance?.allowVerifiedEmailLinking),
    internalBackchannelUrl:
      typeof cfg.internalBackchannelUrl === 'string' ? cfg.internalBackchannelUrl : '',
    allowInsecureInternalHttp: Boolean(cfg.allowInsecureInternalHttp),
    caCertMode: hasStoredCa ? 'keep' : 'system',
    caCertPem: '',
    tokenAuthMethod:
      cfg.tokenAuthMethod === 'client_secret_basic' ||
      cfg.tokenAuthMethod === 'client_secret_post' ||
      cfg.tokenAuthMethod === 'none'
        ? cfg.tokenAuthMethod
        : 'client_secret_post',
    pkce: cfg.pkce !== false,
    clockToleranceSec:
      typeof cfg.clockToleranceSec === 'number'
        ? Math.min(120, Math.max(0, cfg.clockToleranceSec))
        : 60,
    scopesText: scopes,
    claimEmail: typeof claims.email === 'string' ? claims.email : 'email',
    claimEmailVerified:
      typeof claims.emailVerified === 'string' ? claims.emailVerified : 'email_verified',
    claimDisplayName: typeof claims.displayName === 'string' ? claims.displayName : 'name',
    claimUsername:
      typeof claims.username === 'string' ? claims.username : 'preferred_username',
    claimGroups: typeof claims.groups === 'string' ? claims.groups : '',
    fetchUserInfo:
      cfg.fetchUserInfo === 'always' || cfg.fetchUserInfo === 'never' || cfg.fetchUserInfo === 'auto'
        ? cfg.fetchUserInfo
        : 'auto',
    allowUnverifiedEmail: Boolean(cfg.allowUnverifiedEmail),
  };
}

function draftToConfig(
  draft: OidcProviderDraft,
  isEdit: boolean,
  hadStoredCa: boolean,
): Record<string, unknown> {
  const scopes = draft.scopesText
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const claims: Record<string, string> = {};
  if (draft.claimEmail.trim()) claims.email = draft.claimEmail.trim();
  if (draft.claimEmailVerified.trim()) claims.emailVerified = draft.claimEmailVerified.trim();
  if (draft.claimDisplayName.trim()) claims.displayName = draft.claimDisplayName.trim();
  if (draft.claimUsername.trim()) claims.username = draft.claimUsername.trim();
  if (draft.claimGroups.trim()) claims.groups = draft.claimGroups.trim();

  const config: Record<string, unknown> = {
    issuer: draft.issuer.trim(),
    clientId: draft.clientId.trim(),
    tokenAuthMethod: draft.secretMode === 'none' || draft.secretMode === 'clear' ? 'none' : draft.tokenAuthMethod,
    pkce: draft.secretMode === 'none' || draft.secretMode === 'clear' ? true : draft.pkce,
    clockToleranceSec: Math.min(120, Math.max(0, draft.clockToleranceSec)),
    scopes: scopes.length > 0 ? scopes : ['openid', 'email', 'profile'],
    fetchUserInfo: draft.fetchUserInfo,
    allowUnverifiedEmail: draft.allowUnverifiedEmail,
    ...(Object.keys(claims).length > 0 ? { claims } : {}),
  };

  if (draft.internalBackchannelUrl.trim()) {
    config.internalBackchannelUrl = draft.internalBackchannelUrl.trim();
    config.allowInsecureInternalHttp = draft.allowInsecureInternalHttp;
  } else if (isEdit) {
    config.internalBackchannelUrl = '';
    config.allowInsecureInternalHttp = false;
  }

  // CA certificate lifecycle:
  // - If user pasted a PEM (either in 'custom' mode or direct textarea input), send trimmed PEM.
  // - If editing a provider that had a stored CA and user explicitly chose 'system', send '' to clear it.
  // - If 'keep', omit `caCertPem` so backend preserves the stored Root CA verbatim!
  if (draft.caCertPem.trim()) {
    config.caCertPem = draft.caCertPem.trim();
  } else if (isEdit && hadStoredCa && draft.caCertMode === 'system') {
    config.caCertPem = '';
  }

  return config;
}

function draftToSecretMutation(draft: OidcProviderDraft, isEdit: boolean): OidcSecretMutationInput {
  if (draft.secretMode === 'encrypted') {
    return draft.clientSecret.trim()
      ? { action: 'set_encrypted', value: draft.clientSecret }
      : isEdit
        ? { action: 'keep' }
        : { action: 'none' };
  }
  if (draft.secretMode === 'env') {
    return { action: 'set_env', envVar: draft.secretEnvVar.trim() };
  }
  if (draft.secretMode === 'keep') {
    return { action: 'keep' };
  }
  if (draft.secretMode === 'clear') {
    return { action: 'clear' };
  }
  return { action: 'none' };
}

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

function renderLabelWithMeta(label: string, codeKey: string): React.ReactNode {
  return (
    <span className={styles.fieldLabelWithMeta}>
      <span>{label}</span>
      <span className={styles.fieldMeta}>{codeKey}</span>
    </span>
  );
}

export interface OidcProviderDrawerProps {
  open: boolean;
  provider: AdminAuthProviderView | null;
  restoredDraft?: Record<string, unknown> | null;
  configRevision: number;
  canManage: boolean;
  stepUpVerifiedTick?: number;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onDeleted: () => Promise<void>;
  onStepUpRequired: (pending: {
    kind: 'oidc-create' | 'oidc-edit';
    providerId?: string;
    draft: Record<string, unknown>;
  }) => void;
  onConflict: () => Promise<void>;
}

export function OidcProviderDrawer({
  open,
  provider,
  restoredDraft,
  configRevision,
  canManage,
  stepUpVerifiedTick = 0,
  onClose,
  onSaved,
  onDeleted,
  onStepUpRequired,
  onConflict,
}: OidcProviderDrawerProps) {
  const { t } = useLocale();
  const isMobile = useIsMobileViewport();
  const isEdit = Boolean(provider);
  const isCustomAdapter = Boolean(provider && provider.type !== 'oidc');
  const isConfigManaged = provider?.source === 'config';
  const readOnly = !canManage || isConfigManaged || isCustomAdapter;
  const hadStoredCa = Boolean(provider?.caCertConfigured || provider?.config?.caCertPem);

  const [draft, setDraft] = React.useState<OidcProviderDraft>(makeEmptyDraft);
  const [saving, setSaving] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [testResult, setTestResult] = React.useState<OidcConnectionTestResponse | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const [pendingActionAfterStepUp, setPendingActionAfterStepUp] = React.useState<
    'test' | 'save' | 'delete' | null
  >(null);

  const diagnosticsRef = React.useRef<HTMLDivElement | null>(null);
  const errorTopRef = React.useRef<HTMLDivElement | null>(null);
  const lastStepUpTickRef = React.useRef(stepUpVerifiedTick);

  React.useEffect(() => {
    if (!open) {
      setPendingActionAfterStepUp(null);
      return;
    }
    setError(null);
    setTestResult(null);
    setDeleteConfirmOpen(false);
    setPendingActionAfterStepUp(null);
    const base = provider && provider.type === 'oidc' ? draftFromProvider(provider) : makeEmptyDraft();
    setAdvancedOpen(
      Boolean(
        provider &&
          provider.type === 'oidc' &&
          (provider.caCertConfigured || base.internalBackchannelUrl),
      ),
    );
    if (restoredDraft) {
      setDraft({ ...base, ...(restoredDraft as Partial<OidcProviderDraft>), clientSecret: '' });
    } else {
      setDraft(base);
    }
  }, [open, provider, restoredDraft]);

  React.useEffect(() => {
    if (testResult) {
      diagnosticsRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  }, [testResult]);

  React.useEffect(() => {
    if (error) {
      errorTopRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  }, [error]);

  const update = <K extends keyof OidcProviderDraft>(key: K, value: OidcProviderDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const applyPreset = (preset: OidcProviderPreset) => {
    const defaults = PRESET_DEFAULTS[preset];
    setDraft((prev) => ({
      ...prev,
      preset,
      scopesText: defaults.scopesText ?? prev.scopesText,
      claimEmail: defaults.claimEmail ?? prev.claimEmail,
      claimEmailVerified: defaults.claimEmailVerified ?? prev.claimEmailVerified,
      claimDisplayName: defaults.claimDisplayName ?? prev.claimDisplayName,
      claimUsername: defaults.claimUsername ?? prev.claimUsername,
      claimGroups: defaults.claimGroups !== undefined ? defaults.claimGroups : prev.claimGroups,
      tokenAuthMethod: defaults.tokenAuthMethod ?? prev.tokenAuthMethod,
      fetchUserInfo: defaults.fetchUserInfo ?? prev.fetchUserInfo,
      issuer: !prev.issuer && defaults.issuer ? defaults.issuer : prev.issuer,
    }));
  };

  const callbackOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://studio.example.com';
  const callbackUrl = `${callbackOrigin}/api/auth/oauth/${draft.providerId.trim() || '<provider-id>'}/callback`;

  const buildPendingDraftPayload = (): {
    kind: 'oidc-create' | 'oidc-edit';
    providerId?: string;
    draft: Record<string, unknown>;
  } => {
    const { clientSecret: _omit, caCertPem: _omitCa, ...safe } = draft;
    return {
      kind: isEdit ? 'oidc-edit' : 'oidc-create',
      ...(isEdit ? { providerId: provider!.id } : {}),
      draft: safe,
    };
  };

  const handleTest = React.useCallback(async () => {
    setTesting(true);
    setError(null);
    setTestResult(null);
    try {
      const result = await authAdminClient.testOidcProvider({
        providerId: draft.providerId.trim() || undefined,
        existingProviderId: isEdit ? provider!.id : undefined,
        config: draftToConfig(draft, isEdit, hadStoredCa),
        secret: draftToSecretMutation(draft, isEdit),
      });
      setPendingActionAfterStepUp(null);
      setTestResult(result);
    } catch (err) {
      if (isOwnerStepUpRequiredError(err)) {
        setPendingActionAfterStepUp('test');
        onStepUpRequired(buildPendingDraftPayload());
        return;
      }
      const parsed = extractGatewayError(err);
      setError(
        parsed.message ??
          t('admin.auth.drawer.testError', undefined, 'Connection test failed.'),
      );
    } finally {
      setTesting(false);
    }
  }, [draft, hadStoredCa, isEdit, onStepUpRequired, provider, t]);

  const handleSave = React.useCallback(async () => {
    setSaving(true);
    setError(null);
    try {
      if (isEdit) {
        const payload: UpdateAuthProviderPayload = {
          expectedRevision: configRevision,
          displayName: draft.displayName.trim(),
          enabled: draft.enabled,
          config: draftToConfig(draft, true, hadStoredCa),
          secret: draftToSecretMutation(draft, true),
          assurance: { allowVerifiedEmailLinking: draft.allowVerifiedEmailLinking },
        };
        await authAdminClient.updateProvider(provider!.id, payload);
      } else {
        const payload: CreateOidcProviderPayload = {
          providerId: draft.providerId.trim().toLowerCase(),
          displayName: draft.displayName.trim(),
          preset: draft.preset,
          enabled: draft.enabled,
          expectedRevision: configRevision,
          config: draftToConfig(draft, false, false),
          secret: draftToSecretMutation(draft, false),
          assurance: { allowVerifiedEmailLinking: draft.allowVerifiedEmailLinking },
        };
        await authAdminClient.createOidcProvider(payload);
      }
      setPendingActionAfterStepUp(null);
      await onSaved();
      onClose();
    } catch (err) {
      if (isOwnerStepUpRequiredError(err)) {
        setPendingActionAfterStepUp('save');
        onStepUpRequired(buildPendingDraftPayload());
        return;
      }
      if (isConfigConflictError(err)) {
        await onConflict();
        setError(
          t(
            'admin.auth.errors.configConflict',
            undefined,
            'Configuration changed in another session. Latest revision loaded — review and save again.',
          ),
        );
        return;
      }
      const parsed = extractGatewayError(err);
      setError(
        parsed.message ??
          t('admin.auth.drawer.saveError', undefined, 'Failed to save provider configuration.'),
      );
    } finally {
      setSaving(false);
    }
  }, [configRevision, draft, hadStoredCa, isEdit, onClose, onConflict, onSaved, onStepUpRequired, provider, t]);

  const handleDelete = React.useCallback(async () => {
    if (!provider) return;
    setDeleting(true);
    setError(null);
    try {
      await authAdminClient.deleteProvider(provider.id, configRevision);
      setPendingActionAfterStepUp(null);
      setDeleteConfirmOpen(false);
      await onDeleted();
      onClose();
    } catch (err) {
      if (isOwnerStepUpRequiredError(err)) {
        setDeleteConfirmOpen(false);
        setPendingActionAfterStepUp('delete');
        onStepUpRequired(buildPendingDraftPayload());
        return;
      }
      if (isConfigConflictError(err)) {
        await onConflict();
      }
      const parsed = extractGatewayError(err);
      setError(
        parsed.message ??
          t('admin.auth.drawer.deleteError', undefined, 'Failed to delete provider.'),
      );
      setDeleteConfirmOpen(false);
    } finally {
      setDeleting(false);
    }
  }, [configRevision, onClose, onConflict, onDeleted, onStepUpRequired, provider, t]);

  // Automatically resume pending action once password step-up modal succeeds!
  React.useEffect(() => {
    if (stepUpVerifiedTick === lastStepUpTickRef.current) {
      return;
    }
    lastStepUpTickRef.current = stepUpVerifiedTick;
    if (!open || !pendingActionAfterStepUp) {
      return;
    }
    const action = pendingActionAfterStepUp;
    setPendingActionAfterStepUp(null);
    if (action === 'test') {
      void handleTest();
    } else if (action === 'save') {
      void handleSave();
    } else if (action === 'delete') {
      void handleDelete();
    }
  }, [stepUpVerifiedTick, open, pendingActionAfterStepUp, handleTest, handleSave, handleDelete]);

  const canSubmit =
    !readOnly &&
    Boolean(draft.providerId.trim()) &&
    Boolean(draft.displayName.trim()) &&
    Boolean(draft.issuer.trim()) &&
    Boolean(draft.clientId.trim()) &&
    (draft.secretMode !== 'env' || Boolean(draft.secretEnvVar.trim()));

  const secretModeOptions = isEdit
    ? [
        { label: t('admin.auth.drawer.secretKeep', undefined, 'Keep current'), value: 'keep' },
        { label: t('admin.auth.drawer.secretEncrypted', undefined, 'Encrypted'), value: 'encrypted' },
        { label: t('admin.auth.drawer.secretEnv', undefined, 'Env var'), value: 'env' },
        { label: t('admin.auth.drawer.secretClear', undefined, 'Public (PKCE)'), value: 'clear' },
      ]
    : [
        { label: t('admin.auth.drawer.secretEncrypted', undefined, 'Encrypted'), value: 'encrypted' },
        { label: t('admin.auth.drawer.secretEnv', undefined, 'Env var'), value: 'env' },
        { label: t('admin.auth.drawer.secretNone', undefined, 'Public (PKCE)'), value: 'none' },
      ];

  const caModeOptions =
    isEdit && hadStoredCa
      ? [
          { label: t('admin.auth.drawer.caKeep', undefined, 'Keep saved CA'), value: 'keep' },
          { label: t('admin.auth.drawer.caReplace', undefined, 'Replace PEM'), value: 'custom' },
          { label: t('admin.auth.drawer.caSystem', undefined, 'System trust store'), value: 'system' },
        ]
      : [
          { label: t('admin.auth.drawer.caSystem', undefined, 'System trust store'), value: 'system' },
          { label: t('admin.auth.drawer.caCustom', undefined, 'Custom Root CA (PEM)'), value: 'custom' },
        ];

  const footer = (
    <div className={styles.footerBar}>
      <div>
        {isEdit && !readOnly && (
          <UIButton
            danger
            icon={<UIIcon name="trash-2" size="sm" />}
            onClick={() => setDeleteConfirmOpen(true)}
            disabled={saving || deleting}
          >
            {t('admin.auth.drawer.delete', undefined, 'Delete')}
          </UIButton>
        )}
      </div>
      <div className={styles.footerRight}>
        <UIButton onClick={onClose} disabled={saving || deleting}>
          {readOnly ? t('common.close', undefined, 'Close') : t('common.cancel', undefined, 'Cancel')}
        </UIButton>
        {!readOnly && (
          <UIButton
            variant="primary"
            loading={saving}
            disabled={!canSubmit || deleting}
            onClick={() => {
              void handleSave();
            }}
          >
            {isEdit
              ? t('admin.auth.drawer.saveChanges', undefined, 'Save changes')
              : t('admin.auth.drawer.saveAndActivate', undefined, 'Save & activate')}
          </UIButton>
        )}
      </div>
    </div>
  );

  const renderCustomAdapterInspector = (adapter: AdminAuthProviderView) => {
    const redundantMetaKeys = new Set([
      'type',
      'id',
      'label',
      'displayName',
      'directoryId',
      'issuer',
      'order',
      'enabled',
      'preset',
      'assurance',
      'providerNamespaceId',
    ]);
    const configEntries = Object.entries(adapter.config ?? {}).filter(
      ([k]) => !redundantMetaKeys.has(k),
    );
    const statusKey = !adapter.enabled
      ? 'disabled'
      : adapter.operationalState === 'operational'
        ? 'active'
        : adapter.operationalState === 'indeterminate'
          ? 'warning'
          : 'error';
    const statusLabels: Record<string, string> = {
      active: t('admin.auth.status.operational', undefined, 'Operational'),
      disabled: t('admin.auth.status.disabled', undefined, 'Disabled'),
      warning: t('admin.auth.status.indeterminate', undefined, 'Indeterminate'),
      error: t('admin.auth.status.unreachable', undefined, 'Unreachable'),
    };

    return (
      <div className={styles.drawerRoot} data-testid="custom-adapter-inspector">
        <UIAlert
          variant="info"
          showIcon
          message={t(
            'admin.auth.drawer.customAdapterNotice',
            undefined,
            'This custom authentication adapter package is loaded from declarative Gateway configuration and verified against your package integrity and release-age policy.',
          )}
        />

        {adapter.conflict && (
          <UIAlert
            variant="error"
            showIcon
            message={adapter.conflict.message ?? 'Provider namespace conflict detected.'}
          />
        )}

        <div className={styles.section}>
          <div className={styles.sectionHeader}>
            <p className={styles.sectionOverline}>
              {t('admin.auth.drawer.adapterIdentitySection', undefined, 'Adapter identity & status')}
            </p>
            <UIStatusBadge status={statusKey} labels={statusLabels} />
          </div>

          <UIKeyValueList
            columns={2}
            items={[
              {
                key: 'providerId',
                label: t('admin.auth.drawer.providerId', undefined, 'Provider ID'),
                value: adapter.id,
                mono: true,
              },
              {
                key: 'adapterPackage',
                label: t('admin.auth.drawer.adapterPackage', undefined, 'Adapter package'),
                value: adapter.adapterPackageId ?? adapter.type,
                mono: true,
              },
              {
                key: 'flowKind',
                label: t('admin.auth.drawer.flowKind', undefined, 'Auth flow kind'),
                value: <UITag>{adapter.kind ?? 'custom'}</UITag>,
              },
              {
                key: 'emailLinking',
                label: t('admin.auth.drawer.emailLinkingShort', undefined, 'Verified-email linking'),
                value: adapter.assurance?.allowVerifiedEmailLinking
                  ? t('admin.auth.drawer.stateEnabled', undefined, 'Enabled')
                  : t('admin.auth.drawer.stateDisabled', undefined, 'Disabled'),
              },
              {
                key: 'directoryId',
                label: t('admin.auth.drawer.directoryId', undefined, 'Issuer / Directory ID'),
                value: adapter.issuerOrDirectoryId ?? adapter.issuer ?? '—',
                mono: true,
                span: 2,
              },
              ...(adapter.providerNamespaceId
                ? [
                    {
                      key: 'namespaceId',
                      label: t('admin.auth.drawer.namespaceId', undefined, 'Namespace ID'),
                      value: adapter.providerNamespaceId,
                      mono: true,
                      copyText: adapter.providerNamespaceId,
                      span: 2 as const,
                    },
                  ]
                : []),
            ]}
          />
        </div>

        {configEntries.length > 0 && (
          <div className={styles.section}>
            <p className={styles.sectionOverline}>
              {t('admin.auth.drawer.adapterOptionsSection', undefined, 'Configured adapter options')}
            </p>
            <UIKeyValueList
              columns={2}
              items={configEntries.map(([k, v]) => ({
                key: k,
                label: k,
                value: Array.isArray(v) ? v.join(', ') : String(v),
                mono: true,
              }))}
            />
          </div>
        )}

        <div className={styles.section}>
          <p className={styles.sectionOverline}>
            {t('admin.auth.drawer.adapterLifecycleSection', undefined, 'Updating or replacing this adapter')}
          </p>
          <ul className={styles.guideList}>
            <li className={styles.guideItem}>
              <span className={styles.guideIndex}>01</span>
              <p className={styles.guideText}>
                {t(
                  'admin.auth.drawer.adapterGuideTune',
                  undefined,
                  'To tune options (such as labels, fields, or group attributes) while keeping existing user identities, keep the same provider key and directoryId in gateway.auth.providers and restart Host.',
                )}
              </p>
            </li>
            <li className={styles.guideItem}>
              <span className={styles.guideIndex}>02</span>
              <p className={styles.guideText}>
                {t(
                  'admin.auth.drawer.adapterGuideReplace',
                  undefined,
                  'To migrate to another adapter package or UI-managed OIDC provider, add the new provider under a new provider ID, update Group mappings, and remove or disable the previous entry once users have linked or switched.',
                )}
              </p>
            </li>
          </ul>
        </div>
      </div>
    );
  };

  const isPublicPkceClient = draft.secretMode === 'none' || draft.secretMode === 'clear';

  return (
    <>
      <UIDrawer
        open={open}
        onClose={onClose}
        placement="right"
        width={isMobile ? '100vw' : 620}
        contentWrapperStyle={{ width: isMobile ? '100vw' : 'min(620px, 100vw)', maxWidth: '100vw' }}
        title={
          isEdit
            ? provider!.displayName
            : t('admin.auth.drawer.createTitle', undefined, 'Add OIDC provider')
        }
        footer={footer}
      >
        {isCustomAdapter && provider ? (
          renderCustomAdapterInspector(provider)
        ) : (
          <div className={styles.drawerRoot}>
            {isConfigManaged && (
              <UIAlert
                variant="info"
                showIcon
                message={t(
                  'admin.auth.drawer.configManagedNotice',
                  undefined,
                  'This provider is managed by configuration file and is read-only in Studio.',
                )}
              />
            )}

            {provider?.conflict && (
              <UIAlert
                variant="error"
                showIcon
                message={provider.conflict.message ?? 'Provider configuration conflict.'}
              />
            )}

            {error && (
              <div ref={errorTopRef}>
                <UIAlert variant="error" showIcon message={error} />
              </div>
            )}

            {/* ── Section 1: Identity & Endpoints ───────────────────────────── */}
            <div className={styles.section}>
              <div>
                <p className={styles.sectionOverline}>
                  {t('admin.auth.drawer.identitySection', undefined, 'Identity & endpoints')}
                </p>
                <p className={styles.sectionSubtitle}>
                  {t(
                    'admin.auth.drawer.identitySectionHint',
                    undefined,
                    'Provider coordinates and OAuth 2.0 / OpenID Connect discovery issuer.',
                  )}
                </p>
              </div>

              {!isEdit && !readOnly && (
                <UIField label={t('admin.auth.drawer.preset', undefined, 'Provider preset')}>
                  <UISegmented
                    value={draft.preset}
                    onChange={(v) => applyPreset(v as OidcProviderPreset)}
                    options={[
                      { label: 'Generic OIDC', value: 'generic' },
                      { label: 'Keycloak', value: 'keycloak' },
                      { label: 'Google', value: 'google' },
                    ]}
                  />
                </UIField>
              )}

              <div className={styles.gridTwoCol}>
                <UIField
                  label={t('admin.auth.drawer.providerId', undefined, 'Provider ID')}
                  htmlFor="oidc-provider-id"
                  required
                  hint={
                    isEdit
                      ? t(
                          'admin.auth.drawer.immutableField',
                          undefined,
                          'Immutable identity namespace coordinate.',
                        )
                      : t('admin.auth.drawer.providerIdHint', undefined, 'Lowercase slug, e.g. corp-oidc')
                  }
                >
                  <UIInput
                    id="oidc-provider-id"
                    className={styles.monoInput}
                    value={draft.providerId}
                    disabled={isEdit || readOnly}
                    placeholder="corp-oidc"
                    onChange={(v) => update('providerId', v)}
                  />
                </UIField>

                <UIField
                  label={t('admin.auth.drawer.displayName', undefined, 'Display name')}
                  htmlFor="oidc-display-name"
                  required
                  hint={t('admin.auth.drawer.displayNameHint', undefined, 'Shown on the Studio sign-in button.')}
                >
                  <UIInput
                    id="oidc-display-name"
                    value={draft.displayName}
                    disabled={readOnly}
                    placeholder="Corporate SSO"
                    onChange={(v) => update('displayName', v)}
                  />
                </UIField>
              </div>

              <UIField
                label={t('admin.auth.drawer.issuer', undefined, 'Issuer URL')}
                htmlFor="oidc-issuer"
                required
                hint={
                  isEdit
                    ? t(
                        'admin.auth.drawer.issuerImmutable',
                        undefined,
                        'Issuer cannot be changed in place. Create a new provider to migrate issuers.',
                      )
                    : t(
                        'admin.auth.drawer.issuerHint',
                        undefined,
                        'Base HTTPS URL serving /.well-known/openid-configuration.',
                      )
                }
              >
                <UIInput
                  id="oidc-issuer"
                  className={styles.monoInput}
                  value={draft.issuer}
                  disabled={isEdit || readOnly}
                  placeholder="https://idp.company.com/realms/main"
                  onChange={(v) => update('issuer', v)}
                />
              </UIField>

              <UIField
                label={t('admin.auth.drawer.callbackUrl', undefined, 'Gateway callback URL')}
                hint={t(
                  'admin.auth.drawer.callbackHint',
                  undefined,
                  'Register this exact redirect URI in your identity provider.',
                )}
              >
                <div className={styles.callbackRow}>
                  <UIInput value={callbackUrl} readOnly className={styles.monoInput} />
                  <UICopyButton
                    value={callbackUrl}
                    variant="default"
                    size="small"
                    aria-label={t('common.copy', undefined, 'Copy')}
                  />
                </div>
              </UIField>
            </div>

            {/* ── Section 2: Client Credentials ─────────────────────────────── */}
            <div className={styles.section}>
              <div>
                <p className={styles.sectionOverline}>
                  {t('admin.auth.drawer.credentialsSection', undefined, 'Client credentials')}
                </p>
                <p className={styles.sectionSubtitle}>
                  {t(
                    'admin.auth.drawer.credentialsSectionHint',
                    undefined,
                    'Secrets are encrypted at rest with AES-256-GCM or resolved from allowlisted host env vars.',
                  )}
                </p>
              </div>

              <UIField
                label={t('admin.auth.drawer.clientId', undefined, 'Client ID')}
                htmlFor="oidc-client-id"
                required
              >
                <UIInput
                  id="oidc-client-id"
                  className={styles.monoInput}
                  value={draft.clientId}
                  disabled={readOnly}
                  placeholder="kb-labs-studio"
                  onChange={(v) => update('clientId', v)}
                />
              </UIField>

              <UIField label={t('admin.auth.drawer.clientSecret', undefined, 'Client secret')}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {isEdit && provider?.secretConfigured && (
                    <span className={styles.statusLine}>
                      <span className={`${styles.statusDot} ${styles.statusDotSuccess}`} />
                      {t(
                        'admin.auth.drawer.secretCurrentStatus',
                        {
                          source:
                            provider.secretSource === 'env'
                              ? `env:${provider.secretEnvVar ?? ''}`
                              : 'encrypted',
                        },
                        'Currently configured ({source}). Secret values are never displayed.',
                      )}
                    </span>
                  )}
                  {!readOnly && (
                    isMobile ? (
                      <UISelect
                        fullWidth
                        value={draft.secretMode}
                        onChange={(v) => update('secretMode', v as SecretMode | EditSecretMode)}
                        options={secretModeOptions}
                      />
                    ) : (
                      <UISegmented
                        value={draft.secretMode}
                        onChange={(v) => update('secretMode', v as SecretMode | EditSecretMode)}
                        options={secretModeOptions}
                      />
                    )
                  )}
                  {!readOnly && draft.secretMode === 'encrypted' && (
                    <UIInputPassword
                      id="oidc-client-secret"
                      value={draft.clientSecret}
                      autoComplete="new-password"
                      placeholder={t(
                        'admin.auth.drawer.secretPlaceholder',
                        undefined,
                        'Enter client secret (encrypted at rest)',
                      )}
                      onChange={(e) => update('clientSecret', e.target.value)}
                    />
                  )}
                  {!readOnly && draft.secretMode === 'env' && (
                    <UIInput
                      id="oidc-secret-env"
                      className={styles.monoInput}
                      value={draft.secretEnvVar}
                      placeholder="OIDC_CORP_CLIENT_SECRET"
                      onChange={(v) => update('secretEnvVar', v)}
                    />
                  )}
                </div>
              </UIField>
            </div>

            {/* ── Section 3: Sign-in Policy Toggles (2-column aligned rows) ── */}
            <div className={styles.section}>
              <p className={styles.sectionOverline}>
                {t('admin.auth.drawer.policySection', undefined, 'Sign-in policy')}
              </p>

              <div className={styles.settingList}>
                <div className={styles.settingRow}>
                  <div className={styles.settingCopy}>
                    <span className={styles.settingTitle}>
                      {t('admin.auth.drawer.enabled', undefined, 'Enabled')}
                    </span>
                    <p className={styles.settingDesc}>
                      {t(
                        'admin.auth.drawer.enabledHint',
                        undefined,
                        'Show this provider on the sign-in screen and honor its mapped roles.',
                      )}
                    </p>
                  </div>
                  <UISwitch
                    checked={draft.enabled}
                    disabled={readOnly}
                    onChange={(checked) => update('enabled', checked)}
                    aria-label={t('admin.auth.drawer.enabled', undefined, 'Enabled')}
                  />
                </div>

                <div className={styles.settingRow}>
                  <div className={styles.settingCopy}>
                    <span className={styles.settingTitle}>
                      {t(
                        'admin.auth.drawer.allowEmailLinking',
                        undefined,
                        'Allow verified-email auto-linking for existing accounts',
                      )}
                    </span>
                    <p className={styles.settingDesc}>
                      {t(
                        'admin.auth.drawer.allowEmailLinkingHint',
                        undefined,
                        'When disabled, email collisions require explicit manual linking from /account/identities.',
                      )}
                    </p>
                  </div>
                  <UISwitch
                    checked={draft.allowVerifiedEmailLinking}
                    disabled={readOnly}
                    onChange={(checked) => update('allowVerifiedEmailLinking', checked)}
                    aria-label={t(
                      'admin.auth.drawer.allowEmailLinking',
                      undefined,
                      'Allow verified-email auto-linking for existing accounts',
                    )}
                  />
                </div>
              </div>
            </div>

            {/* ── Section 4: Internal Network, TLS & Claims ─────────────────── */}
            <div className={styles.section}>
              <button
                type="button"
                className={styles.disclosureTrigger}
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((prev) => !prev)}
              >
                <div className={styles.disclosureTriggerMeta}>
                  <span>
                    {t(
                      'admin.auth.drawer.advancedSection',
                      undefined,
                      'Internal network & claims',
                    )}
                  </span>
                  <span className={styles.sectionSubtitle}>
                    {t(
                      'admin.auth.drawer.advancedSectionHint',
                      undefined,
                      'Custom Root CA, split-horizon backchannel, PKCE, and OIDC claim paths.',
                    )}
                  </span>
                </div>
                <UIIcon
                  name="chevron-right"
                  size="sm"
                  className={`${styles.disclosureChevron} ${advancedOpen ? styles.disclosureChevronOpen : ''}`}
                />
              </button>

              {advancedOpen && (
                <div className={styles.accordionBody}>
                        <UIField
                          label={t('admin.auth.drawer.backchannelUrl', undefined, 'Internal backchannel URL')}
                          htmlFor="oidc-backchannel-url"
                          hint={t(
                            'admin.auth.drawer.backchannelHint',
                            undefined,
                            'Optional split-horizon base URL used for discovery, token exchange, JWKS, and UserInfo.',
                          )}
                        >
                          <UIInput
                            id="oidc-backchannel-url"
                            className={styles.monoInput}
                            value={draft.internalBackchannelUrl}
                            disabled={readOnly}
                            placeholder="https://keycloak.internal:8443/realms/main"
                            onChange={(v) => update('internalBackchannelUrl', v)}
                          />
                        </UIField>

                        <UIField
                          label={t('admin.auth.drawer.caCertPem', undefined, 'Custom Root CA (PEM)')}
                          htmlFor="oidc-ca-pem"
                          hint={t(
                            'admin.auth.drawer.caCertHint',
                            undefined,
                            'Trust private/internal corporate PKI certificates without disabling TLS verification.',
                          )}
                        >
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                            {isEdit && hadStoredCa && (
                              <span className={styles.statusLine}>
                                <span
                                  className={`${styles.statusDot} ${draft.caCertMode === 'system' ? styles.statusDotWarning : styles.statusDotSuccess}`}
                                />
                                {draft.caCertMode === 'system'
                                  ? t(
                                      'admin.auth.drawer.caWillClear',
                                      undefined,
                                      'Saved Root CA will be removed on save (reverting to system trust store).',
                                    )
                                  : t(
                                      'admin.auth.drawer.caStoredStatus',
                                      undefined,
                                      'Custom Root CA certificate stored and active.',
                                    )}
                              </span>
                            )}
                            {!readOnly && (
                              isMobile ? (
                                <UISelect
                                  fullWidth
                                  value={draft.caCertMode}
                                  onChange={(v) => {
                                    const nextMode = v as CaCertMode;
                                    update('caCertMode', nextMode);
                                    if (nextMode !== 'custom') {
                                      update('caCertPem', '');
                                    }
                                  }}
                                  options={caModeOptions}
                                />
                              ) : (
                                <UISegmented
                                  value={draft.caCertMode}
                                  onChange={(v) => {
                                    const nextMode = v as CaCertMode;
                                    update('caCertMode', nextMode);
                                    if (nextMode !== 'custom') {
                                      update('caCertPem', '');
                                    }
                                  }}
                                  options={caModeOptions}
                                />
                              )
                            )}
                            {draft.caCertMode === 'custom' && (
                              <UIInputTextArea
                                id="oidc-ca-pem"
                                className={styles.monoTextarea}
                                rows={4}
                                disabled={readOnly}
                                value={draft.caCertPem}
                                placeholder="-----BEGIN CERTIFICATE-----"
                                onChange={(e) => {
                                  const val = e.target.value;
                                  update('caCertPem', val);
                                }}
                              />
                            )}
                          </div>
                        </UIField>

                        <div className={styles.gridTwoCol}>
                          <UIField label={t('admin.auth.drawer.tokenAuthMethod', undefined, 'Token auth method')}>
                            <UISelect
                              fullWidth
                              value={isPublicPkceClient ? 'none' : draft.tokenAuthMethod}
                              disabled={readOnly || isPublicPkceClient}
                              onChange={(v) => update('tokenAuthMethod', v as OidcTokenAuthMethod)}
                              options={[
                                { label: 'client_secret_post', value: 'client_secret_post' },
                                { label: 'client_secret_basic', value: 'client_secret_basic' },
                                { label: 'none (Public PKCE)', value: 'none' },
                              ]}
                            />
                          </UIField>
                          <UIField label={t('admin.auth.drawer.clockTolerance', undefined, 'Clock tolerance (sec)')}>
                            <UIInputNumber
                              min={0}
                              max={120}
                              value={draft.clockToleranceSec}
                              disabled={readOnly}
                              onChange={(v) => update('clockToleranceSec', typeof v === 'number' ? v : 60)}
                              style={{ width: '100%' }}
                            />
                          </UIField>
                        </div>

                        <div className={styles.settingList}>
                          <div className={styles.settingRow}>
                            <div className={styles.settingCopy}>
                              <span className={styles.settingTitle}>PKCE (S256)</span>
                              <p className={styles.settingDesc}>
                                {t(
                                  'admin.auth.drawer.pkceHint',
                                  undefined,
                                  'Protect authorization codes against interception with RFC 7636 S256 challenge.',
                                )}
                              </p>
                            </div>
                            <UISwitch
                              checked={isPublicPkceClient ? true : draft.pkce}
                              disabled={readOnly || isPublicPkceClient}
                              onChange={(checked) => update('pkce', checked)}
                              aria-label="PKCE (S256)"
                            />
                          </div>

                          <div className={styles.settingRow}>
                            <div className={styles.settingCopy}>
                              <span className={styles.settingTitle}>
                                {t(
                                  'admin.auth.drawer.allowInsecureHttp',
                                  undefined,
                                  'Allow plaintext HTTP on internal backchannel URL only',
                                )}
                              </span>
                              <p className={styles.settingDesc}>
                                {t(
                                  'admin.auth.drawer.allowInsecureHttpHint',
                                  undefined,
                                  'Only for isolated cluster-internal mesh traffic to the configured backchannel origin.',
                                )}
                              </p>
                            </div>
                            <UISwitch
                              checked={draft.allowInsecureInternalHttp}
                              disabled={readOnly || !draft.internalBackchannelUrl.trim()}
                              onChange={(checked) => update('allowInsecureInternalHttp', checked)}
                              aria-label={t(
                                'admin.auth.drawer.allowInsecureHttp',
                                undefined,
                                'Allow plaintext HTTP on internal backchannel URL only',
                              )}
                            />
                          </div>

                          <div className={styles.settingRow}>
                            <div className={styles.settingCopy}>
                              <span className={styles.settingTitle}>
                                {t('admin.auth.drawer.allowUnverifiedEmail', undefined, 'Allow unverified email')}
                              </span>
                              <p className={styles.settingDesc}>
                                {t(
                                  'admin.auth.drawer.allowUnverifiedEmailHint',
                                  undefined,
                                  'Accept tokens where email_verified is false (only for trusted private corporate directories).',
                                )}
                              </p>
                            </div>
                            <UISwitch
                              checked={draft.allowUnverifiedEmail}
                              disabled={readOnly}
                              onChange={(checked) => update('allowUnverifiedEmail', checked)}
                              aria-label={t('admin.auth.drawer.allowUnverifiedEmail', undefined, 'Allow unverified email')}
                            />
                          </div>
                        </div>

                        <UIField label={t('admin.auth.drawer.scopes', undefined, 'OAuth scopes')}>
                          <UIInput
                            className={styles.monoInput}
                            value={draft.scopesText}
                            disabled={readOnly}
                            placeholder="openid email profile"
                            onChange={(v) => update('scopesText', v)}
                          />
                        </UIField>

                        <p className={styles.subHeading}>
                          {t('admin.auth.drawer.claimsHeading', undefined, 'Claim mapping & UserInfo')}
                        </p>

                        <div className={styles.gridTwoCol}>
                          <UIField
                            label={renderLabelWithMeta(
                              t('admin.auth.drawer.claimGroups', undefined, 'Groups / roles claim'),
                              'claims.groups',
                            )}
                          >
                            <UIInput
                              className={styles.monoInput}
                              value={draft.claimGroups}
                              disabled={readOnly}
                              placeholder="realm_access.roles"
                              onChange={(v) => update('claimGroups', v)}
                            />
                          </UIField>
                          <UIField label={t('admin.auth.drawer.fetchUserInfo', undefined, 'UserInfo endpoint')}>
                            <UISelect
                              fullWidth
                              value={draft.fetchUserInfo}
                              disabled={readOnly}
                              onChange={(v) => update('fetchUserInfo', v as OidcUserInfoMode)}
                              options={[
                                { label: t('admin.auth.drawer.userInfoAuto', undefined, 'Auto (when claims missing)'), value: 'auto' },
                                { label: t('admin.auth.drawer.userInfoAlways', undefined, 'Always fetch UserInfo'), value: 'always' },
                                { label: t('admin.auth.drawer.userInfoNever', undefined, 'ID token only (never)'), value: 'never' },
                              ]}
                            />
                          </UIField>
                        </div>

                        <div className={styles.gridTwoCol}>
                          <UIField
                            label={renderLabelWithMeta(
                              t('admin.auth.drawer.claimEmailLabel', undefined, 'Email claim'),
                              'claims.email',
                            )}
                          >
                            <UIInput
                              className={styles.monoInput}
                              value={draft.claimEmail}
                              disabled={readOnly}
                              onChange={(v) => update('claimEmail', v)}
                            />
                          </UIField>
                          <UIField
                            label={renderLabelWithMeta(
                              t('admin.auth.drawer.claimEmailVerifiedLabel', undefined, 'Email verified claim'),
                              'claims.emailVerified',
                            )}
                          >
                            <UIInput
                              className={styles.monoInput}
                              value={draft.claimEmailVerified}
                              disabled={readOnly}
                              onChange={(v) => update('claimEmailVerified', v)}
                            />
                          </UIField>
                          <UIField
                            label={renderLabelWithMeta(
                              t('admin.auth.drawer.claimDisplayNameLabel', undefined, 'Display name claim'),
                              'claims.displayName',
                            )}
                          >
                            <UIInput
                              className={styles.monoInput}
                              value={draft.claimDisplayName}
                              disabled={readOnly}
                              onChange={(v) => update('claimDisplayName', v)}
                            />
                          </UIField>
                          <UIField
                            label={renderLabelWithMeta(
                              t('admin.auth.drawer.claimUsernameLabel', undefined, 'Username claim'),
                              'claims.username',
                            )}
                          >
                            <UIInput
                              className={styles.monoInput}
                              value={draft.claimUsername}
                              disabled={readOnly}
                              onChange={(v) => update('claimUsername', v)}
                            />
                          </UIField>
                        </div>
                </div>
              )}
            </div>

            {/* ── Section 5: Live Connection Diagnostics ────────────────────── */}
            {!readOnly && (
              <div ref={diagnosticsRef} className={styles.diagnosticsBox}>
                <div className={styles.diagnosticsHeader}>
                  <div className={styles.diagnosticsCopy}>
                    <span className={styles.settingTitle}>
                      {t('admin.auth.drawer.diagnosticsTitle', undefined, 'Connection diagnostics')}
                    </span>
                    <p className={styles.settingDesc}>
                      {t(
                        'admin.auth.drawer.diagnosticsHint',
                        undefined,
                        'Verify TLS trust, OpenID discovery, issuer match, JWKS signing keys, and UserInfo.',
                      )}
                    </p>
                  </div>
                  <UIButton
                    variant="default"
                    loading={testing}
                    disabled={!draft.issuer.trim() || !draft.clientId.trim()}
                    onClick={() => {
                      void handleTest();
                    }}
                  >
                    {t('admin.auth.drawer.testConnection', undefined, 'Test connection')}
                  </UIButton>
                </div>

                {testResult && (
                  <div data-testid="oidc-test-checklist" className={styles.checklist}>
                    <UIText size="xs" weight="semibold">
                      {testResult.ok
                        ? t('admin.auth.drawer.testPassed', undefined, 'Connection checks passed')
                        : t('admin.auth.drawer.testFailed', undefined, 'Connection checks reported issues')}
                    </UIText>
                    {testResult.checks.map((check) => {
                      const markTone =
                        check.status === 'skipped'
                          ? 'default'
                          : check.ok
                            ? 'success'
                            : check.status === 'warn'
                              ? 'warning'
                              : 'error';
                      return (
                        <div key={check.id} className={styles.checkRow}>
                          <UIStatusMark tone={markTone} ariaLabel={check.label ?? check.id} />
                          <div className={styles.checkBody}>
                            <UIText size="xs" weight="medium">
                              {check.label ?? check.id}
                            </UIText>
                            {check.message && (
                              <UIText as="p" size="xs" color="secondary" mb={0}>
                                {check.message}
                              </UIText>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </UIDrawer>

      <UIConfirmModal
        open={deleteConfirmOpen}
        title={t('admin.auth.drawer.deleteConfirmTitle', undefined, 'Delete authentication provider?')}
        description={t(
          'admin.auth.drawer.deleteConfirmBody',
          { name: provider?.displayName ?? '' },
          'Users will no longer be able to sign in with {name}. Linked group mappings for this provider will be disabled.',
        )}
        confirmLabel={t('admin.auth.drawer.delete', undefined, 'Delete')}
        danger
        loading={deleting}
        onCancel={() => setDeleteConfirmOpen(false)}
        onConfirm={() => {
          void handleDelete();
        }}
      />
    </>
  );
}
