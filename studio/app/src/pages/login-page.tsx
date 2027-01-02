/**
 * @module @kb-labs/studio-app/pages/login-page
 *
 * Dynamic Studio login page (ADR-0020, evolved in ADR-0063 §1.3 for schema-driven
 * `credentials` adapters, multi-provider selection, OIDC/SAML `redirect` flows
 * with `?returnTo=` preservation, and explicit proxy-managed logout notices).
 */

import * as React from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import type { AuthCredentialFieldSchema, ProviderPublicDescriptor } from '@kb-labs/core-contracts';
import { decodeUxSuccessResult } from '@kb-labs/core-platform/ux-result';
import {
  UIAlert,
  UIAuthShell,
  UIButton,
  UIForm,
  UIFormItem,
  UIIcon,
  UIInput,
  UIInputPassword,
  UISegmented,
  UISelect,
  useUIForm,
} from '@kb-labs/studio-ui-kit';
import { useAuth } from '@/auth/auth-provider';
import { useLocale } from '@kb-labs/studio-hooks';
import styles from './login-page.module.css';

// ── Provider descriptor helpers ───────────────────────────────────────────────

export interface StudioProviderDescriptor extends Omit<ProviderPublicDescriptor, 'kind'> {
  readonly kind?: 'password' | 'credentials' | 'redirect' | 'request' | string;
  readonly kinds?: readonly string[];
  readonly displayName?: string;
}

const DEFAULT_PASSWORD_FIELDS: readonly AuthCredentialFieldSchema[] = [
  {
    name: 'email',
    label: 'Email',
    type: 'email',
    required: true,
    secret: false,
    autoComplete: 'email',
  },
  {
    name: 'password',
    label: 'Password',
    type: 'password',
    required: true,
    secret: true,
    autoComplete: 'current-password',
  },
];

const FALLBACK_EMAIL_PROVIDER: StudioProviderDescriptor = {
  id: 'email-password',
  kind: 'password',
};

function supportsCredentialsFlow(provider: StudioProviderDescriptor): boolean {
  return (
    provider.kind === 'password' ||
    provider.kind === 'credentials' ||
    Boolean(provider.flows?.includes('credentials')) ||
    Boolean(provider.kinds?.includes('credentials')) ||
    Boolean(provider.kinds?.includes('password'))
  );
}

function supportsRedirectFlow(provider: StudioProviderDescriptor): boolean {
  return (
    provider.kind === 'redirect' ||
    Boolean(provider.flows?.includes('redirect')) ||
    Boolean(provider.kinds?.includes('redirect'))
  );
}

function getProviderTitle(
  provider: StudioProviderDescriptor,
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
): string {
  if (
    provider.id === 'email-password' &&
    !provider.displayName &&
    (!provider.label || provider.label === 'Email & Password')
  ) {
    return t('auth.emailPasswordMethod', undefined, 'Email & Password');
  }
  return provider.displayName ?? provider.label ?? provider.id;
}

function getProviderFields(provider: StudioProviderDescriptor): readonly AuthCredentialFieldSchema[] {
  if (Array.isArray(provider.fields) && provider.fields.length > 0) {
    return provider.fields;
  }
  return DEFAULT_PASSWORD_FIELDS;
}

function sanitizeReturnTo(candidate: string | null | undefined): string | null {
  if (typeof candidate !== 'string') {
    return null;
  }
  const trimmed = candidate.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return null;
  }
  return trimmed;
}

// ── Component ─────────────────────────────────────────────────────────────────

export function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const auth = useAuth();
  const { t } = useLocale();

  const searchParams = React.useMemo(() => new URLSearchParams(location.search), [location.search]);
  const queryReturnTo = React.useMemo(
    () => sanitizeReturnTo(searchParams.get('returnTo')),
    [searchParams],
  );
  const stateReturnTo = React.useMemo(() => {
    const target = (
      location.state as {
        from?: { pathname?: string; search?: string; hash?: string };
      } | null
    )?.from;
    if (!target?.pathname) {
      return null;
    }
    return sanitizeReturnTo(`${target.pathname}${target.search ?? ''}${target.hash ?? ''}`);
  }, [location.state]);

  const destination = queryReturnTo ?? stateReturnTo ?? '/';
  const hasExplicitReturnTo = Boolean(queryReturnTo) || (stateReturnTo !== null && stateReturnTo !== '/');
  const returnToQuery = hasExplicitReturnTo
    ? `?returnTo=${encodeURIComponent(destination)}`
    : '';

  const isProxyManagedLogout =
    searchParams.get('logout') === 'proxy-managed' || Boolean(auth.proxyLogoutNotice);
  const oauthError = searchParams.get('error') === 'oauth';
  const oauthReason = searchParams.get('reason');
  const noAutoSso = searchParams.get('noAutoSso') === '1';

  const oauthErrorMessage = React.useMemo(() => {
    switch (oauthReason) {
      case 'uninvited':
      case 'invite_required':
        return t(
          'auth.oauthErrors.inviteRequired',
          undefined,
          'An invitation is required to join this workspace. Contact your administrator.',
        );
      case 'domain_not_allowed':
        return t(
          'auth.oauthErrors.domainNotAllowed',
          undefined,
          'Your email domain is not allowed to sign in to this workspace.',
        );
      case 'missing_required_group':
      case 'group_required':
        return t(
          'auth.oauthErrors.groupRequired',
          undefined,
          'Your account is not a member of a required identity provider group.',
        );
      case 'unverified_email':
      case 'email_unverified':
        return t(
          'auth.oauthErrors.emailUnverified',
          undefined,
          'Your email address must be verified by your identity provider before signing in.',
        );
      case 'provider_unavailable':
        return t(
          'auth.oauthErrors.providerUnavailable',
          undefined,
          'This SSO provider is currently unavailable. Please retry or use another sign-in method.',
        );
      case 'invalid_invite':
        return t(
          'auth.oauthErrors.invalidInvite',
          undefined,
          'This invitation link is invalid, expired, or does not match the selected provider.',
        );
      case 'email_already_registered':
        return t(
          'auth.oauthErrors.emailAlreadyRegistered',
          undefined,
          'An account with this email already exists. Sign in with your existing method and link this provider in Sign-in methods.',
        );
      case 'provider_not_allowed':
        return t(
          'auth.oauthErrors.providerNotAllowed',
          undefined,
          'This sign-in provider is not allowed for your account or invitation.',
        );
      case 'user_inactive':
      case 'account_disabled':
        return t(
          'auth.oauthErrors.userInactive',
          undefined,
          'Your account is disabled. Contact your workspace administrator.',
        );
      case 'auto_link_disabled':
        return t(
          'auth.oauthErrors.autoLinkDisabled',
          undefined,
          'Automatic account linking is disabled for this provider. Sign in with your existing method and link it manually.',
        );
      case 'privilege_escalation':
        return t(
          'auth.oauthErrors.privilegeEscalation',
          undefined,
          'Invitation permissions changed after it was issued. Request a new invitation.',
        );
      case 'idp_error':
      case 'cancelled':
        return t(
          'auth.oauthErrors.cancelled',
          undefined,
          'Sign-in was cancelled or the identity provider returned an error. Please try again.',
        );
      default:
        return t(
          'auth.ssoFailed',
          undefined,
          'Single sign-on could not be completed. Verify your account access or try again.',
        );
    }
  }, [oauthReason, t]);

  const { login } = auth;
  const [form] = useUIForm<Record<string, string>>();
  const [providers, setProviders] = React.useState<StudioProviderDescriptor[]>([]);
  const [autoRedirectProviderId, setAutoRedirectProviderId] = React.useState<string | null>(null);
  const [providersLoaded, setProvidersLoaded] = React.useState(false);
  const [selectedProviderId, setSelectedProviderId] = React.useState<string>('email-password');
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);
  const autoRedirectTriggeredRef = React.useRef(false);

  // Auto-navigate when auth resolves to authenticated, EXCEPT when displaying an
  // explicit proxy-managed logout notice (S-398.15) where the upstream proxy may
  // still assert ambient identity headers.
  React.useEffect(() => {
    if (auth.status === 'authenticated' && !isProxyManagedLogout) {
      navigate(destination, { replace: true });
    }
  }, [auth.status, navigate, destination, isProxyManagedLogout]);

  // Load available providers on mount.
  React.useEffect(() => {
    let active = true;
    fetch('/api/auth/providers', { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : Promise.resolve([])))
      .then((data: unknown) => {
        if (!active) return;
        const payload =
          data && typeof data === 'object' && (data as { ok?: unknown }).ok === true
            ? decodeUxSuccessResult<unknown>(data)
            : data;
        const list = Array.isArray(payload)
          ? payload
          : Array.isArray((payload as { providers?: unknown })?.providers)
            ? (payload as { providers: unknown[] }).providers
            : [];
        const autoRedirect =
          payload &&
          typeof payload === 'object' &&
          typeof (payload as { autoRedirectProviderId?: unknown }).autoRedirectProviderId === 'string'
            ? (payload as { autoRedirectProviderId: string }).autoRedirectProviderId
            : null;
        const typed = list as StudioProviderDescriptor[];
        setProviders(typed);
        setAutoRedirectProviderId(autoRedirect);
        setProvidersLoaded(true);
      })
      .catch(() => {
        if (!active) return;
        setProviders([FALLBACK_EMAIL_PROVIDER]);
        setProvidersLoaded(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const credentialProviders = React.useMemo(
    () =>
      providersLoaded
        ? providers.filter(supportsCredentialsFlow)
        : providers.length > 0
          ? providers.filter(supportsCredentialsFlow)
          : [FALLBACK_EMAIL_PROVIDER],
    [providers, providersLoaded],
  );

  const redirectProviders = React.useMemo(
    () => providers.filter(supportsRedirectFlow),
    [providers],
  );

  // Auto-redirect to the single operational SSO provider when configured (`S-506.6`).
  React.useEffect(() => {
    if (
      autoRedirectTriggeredRef.current ||
      !providersLoaded ||
      !autoRedirectProviderId ||
      noAutoSso ||
      oauthError ||
      isProxyManagedLogout ||
      auth.status !== 'anonymous'
    ) {
      return;
    }
    autoRedirectTriggeredRef.current = true;
    const targetUrl = `/api/auth/oauth/${encodeURIComponent(autoRedirectProviderId)}/start${returnToQuery}`;
    window.location.assign(targetUrl);
  }, [
    providersLoaded,
    autoRedirectProviderId,
    noAutoSso,
    oauthError,
    isProxyManagedLogout,
    auth.status,
    returnToQuery,
  ]);

  // Ensure selectedProviderId points to an active credential provider whenever the list changes.
  React.useEffect(() => {
    if (credentialProviders.length === 0) {
      return;
    }
    if (!credentialProviders.some((p) => p.id === selectedProviderId)) {
      setSelectedProviderId(credentialProviders[0]!.id);
    }
  }, [credentialProviders, selectedProviderId]);

  const selectedProvider = React.useMemo(
    () =>
      credentialProviders.find((p) => p.id === selectedProviderId) ?? credentialProviders[0],
    [credentialProviders, selectedProviderId],
  );

  const activeFields = React.useMemo(
    () => (selectedProvider ? getProviderFields(selectedProvider) : []),
    [selectedProvider],
  );

  const handleSelectProvider = React.useCallback(
    (nextId: string) => {
      setSelectedProviderId(nextId);
      setError(null);
      form.resetFields();
    },
    [form],
  );

  const handleSubmit = async (values: Record<string, string>) => {
    if (!selectedProvider) {
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const credentials: Record<string, string> = {};
      for (const field of activeFields) {
        const raw = values[field.name];
        if (typeof raw === 'string') {
          const isOptional =
            field.required === false || (field.required === undefined && field.type === 'otp');
          if (!isOptional || raw.length > 0) {
            credentials[field.name] = raw;
          }
        }
      }

      const isLegacyEmailPassword =
        selectedProvider.id === 'email-password' &&
        (!selectedProvider.fields || selectedProvider.fields.length === 0);

      if (isLegacyEmailPassword) {
        await login(credentials.email ?? '', credentials.password ?? '');
      } else {
        await login({
          providerId: selectedProvider.id,
          credentials,
        });
      }
      auth.clearProxyLogoutNotice?.();
      navigate(destination, { replace: true });
    } catch {
      // Uniform failure message per CD-8 — never reveals which credential field failed.
      setError(t('auth.invalidCredentials', undefined, 'Invalid credentials'));
    } finally {
      setLoading(false);
    }
  };

  const showCredentialForm = credentialProviders.length > 0 && Boolean(selectedProvider);

  return (
    <UIAuthShell
      title={t('auth.title', undefined, 'Welcome back')}
      description={t(
        'auth.subtitle',
        undefined,
        'Sign in with your workspace credentials or identity provider.',
      )}
      maxWidth={400}
    >
      {/* Explicit proxy-managed session notice (S-398.15) */}
      {isProxyManagedLogout && (
        <div className={styles.notice} role="status" data-testid="proxy-logout-notice">
          <UIAlert
            variant="warning"
            showIcon
            message={t(
              'auth.proxyLogoutTitle',
              undefined,
              'Session managed by upstream authentication proxy',
            )}
            description={t(
              'auth.proxyLogoutDescription',
              undefined,
              'Local Studio cookies were cleared, but your session is controlled by an upstream identity proxy. Sign out through your corporate proxy or close all browser windows to end access completely.',
            )}
          />
        </div>
      )}

      {/* OAuth/SAML redirect callback failure notice (S-398.8 / S-399.3) */}
      {oauthError && !error && (
        <div className={styles.error}>
          <UIAlert
            variant="error"
            showIcon
            message={oauthErrorMessage}
          />
        </div>
      )}

      {/* Credential provider selector when multiple credential adapters are active (S-398.2) */}
      {credentialProviders.length > 1 && selectedProvider && (
        <div className={styles.providerSelector}>
          {credentialProviders.length === 2 &&
          credentialProviders.every((p) => getProviderTitle(p, t).length <= 22) ? (
            <UISegmented
              block
              aria-label={t('auth.providerAriaLabel', undefined, 'Authentication provider')}
              value={selectedProvider.id}
              options={credentialProviders.map((p) => ({
                label: getProviderTitle(p, t),
                value: p.id,
              }))}
              onChange={(val) => handleSelectProvider(String(val))}
            />
          ) : (
            <UISelect
              fullWidth
              aria-label={t('auth.providerAriaLabel', undefined, 'Authentication provider')}
              value={selectedProvider.id}
              options={credentialProviders.map((p) => ({
                label: getProviderTitle(p, t),
                value: p.id,
              }))}
              onChange={(val) => {
                if (typeof val === 'string') {
                  handleSelectProvider(val);
                }
              }}
            />
          )}
        </div>
      )}

      {/* Dynamic credentials form */}
      {showCredentialForm && selectedProvider && (
        <UIForm
          key={selectedProvider.id}
          aria-label={t('auth.formAriaLabel', undefined, 'login form')}
          form={form}
          layout="vertical"
          requiredMark={false}
          onFinish={(values) => {
            void handleSubmit(values as Record<string, string>);
          }}
        >
          {activeFields.map((field) => {
            const isRequired =
              field.required !== undefined ? field.required : field.type !== 'otp';
            const localizedLabel =
              field.name === 'email' && field.label === 'Email'
                ? t('auth.email', undefined, 'Email')
                : field.name === 'password' && field.label === 'Password'
                  ? t('auth.password', undefined, 'Password')
                  : field.label;
            const rules: Array<Record<string, unknown>> = [];
            if (isRequired) {
              rules.push({
                required: true,
                message:
                  field.name === 'email' && field.label === 'Email'
                    ? t('auth.emailRequired', undefined, 'Email is required')
                    : field.name === 'password' && field.label === 'Password'
                      ? t('auth.passwordRequired', undefined, 'Password is required')
                      : t('auth.fieldRequired', { label: localizedLabel }, '{label} is required'),
              });
            }
            if (field.type === 'email') {
              rules.push({
                type: 'email',
                message: t('auth.emailInvalid', undefined, 'Enter a valid email address'),
              });
            }
            if (typeof field.maxLength === 'number' && field.maxLength > 0) {
              rules.push({
                max: field.maxLength,
                message: t(
                  'auth.fieldMaxLength',
                  { label: localizedLabel, max: field.maxLength },
                  '{label} must be at most {max} characters',
                ),
              });
            }

            return (
              <div key={field.name} className={styles.fieldWrap}>
                <UIFormItem
                  className={styles.field}
                  label={localizedLabel}
                  name={field.name}
                  rules={rules}
                >
                  {field.type === 'password' ? (
                    <UIInputPassword
                      id={field.name}
                      autoComplete={field.autoComplete ?? 'current-password'}
                      maxLength={field.maxLength}
                      placeholder={field.placeholder}
                      size="middle"
                    />
                  ) : field.type === 'otp' ? (
                    <UIInput
                      id={field.name}
                      type={field.secret ? 'password' : 'text'}
                      inputMode="numeric"
                      autoComplete={field.autoComplete ?? 'one-time-code'}
                      maxLength={field.maxLength}
                      placeholder={field.placeholder}
                      size="middle"
                    />
                  ) : field.type === 'email' ? (
                    <UIInput
                      id={field.name}
                      type="email"
                      autoComplete={field.autoComplete ?? 'email'}
                      maxLength={field.maxLength}
                      placeholder={field.placeholder}
                      size="middle"
                    />
                  ) : (
                    <UIInput
                      id={field.name}
                      type="text"
                      autoComplete={field.autoComplete ?? 'username'}
                      maxLength={field.maxLength}
                      placeholder={field.placeholder}
                      size="middle"
                    />
                  )}
                </UIFormItem>
              </div>
            );
          })}

          {error && (
            <div className={styles.error}>
              <UIAlert variant="error" message={error} showIcon />
            </div>
          )}

          <UIButton
            htmlType="submit"
            variant="primary"
            size="middle"
            loading={loading}
            disabled={loading}
            className={styles.submit}
          >
            {loading
              ? t('auth.signingIn', undefined, 'Signing in…')
              : t('auth.submit', undefined, 'Sign in')}
          </UIButton>
        </UIForm>
      )}

      {/* Divider when both credential form and redirect SSO providers exist */}
      {showCredentialForm && redirectProviders.length > 0 && (
        <div aria-hidden="true" className={styles.divider}>
          {t('auth.or', undefined, 'or')}
        </div>
      )}

      {/* Redirect (OIDC / OAuth2 / SAML 2.0) providers */}
      {redirectProviders.map((provider) => {
        const isUnavailable = provider.operationalState === 'unavailable';
        const providerTitle = getProviderTitle(provider, t);
        if (isUnavailable) {
          return (
            <div key={provider.id} className={styles.unavailableProviderWrap}>
              <span className={`${styles.providerLink} ${styles.providerLinkDisabled}`} aria-disabled="true">
                <UIIcon name="building-2" size="base" />
                {t('auth.continueWith', { provider: providerTitle }, 'Continue with {provider}')}
              </span>
              <span className={styles.unavailableHint}>
                {t('auth.providerUnavailableHint', undefined, 'Temporarily unavailable')}
              </span>
            </div>
          );
        }
        return (
          <a
            key={provider.id}
            href={`/api/auth/oauth/${encodeURIComponent(provider.id)}/start${returnToQuery}`}
            className={styles.providerLink}
          >
            <UIIcon name="building-2" size="base" />
            {t('auth.continueWith', { provider: providerTitle }, 'Continue with {provider}')}
          </a>
        );
      })}

      <p className={styles.recoverLink}>
        <Link to="/recover">{t('auth.recoverOwnerLink', undefined, 'Owner break-glass recovery')}</Link>
      </p>
    </UIAuthShell>
  );
}
