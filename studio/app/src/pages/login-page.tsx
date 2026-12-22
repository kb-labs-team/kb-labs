/**
 * @module @kb-labs/studio-app/pages/login-page
 *
 * Real login page for Studio (ADR-0020, Phase 2.4).
 *
 * Replaces the old fake role-select login placeholder.
 *
 * Behaviour:
 *   - On mount: GET /api/auth/providers to discover available providers.
 *   - For providers with kind='password': renders an email + password form.
 *   - For providers with kind='redirect' (OAuth/OIDC): renders a
 *     "Continue with {id}" link pointing at /api/auth/oauth/{id}/start.
 *     The link is a plain anchor — the gateway start endpoint replies with a
 *     302 to the upstream IdP, so a full-page navigation is exactly right
 *     (no JS, no fetch — the browser must follow cross-site redirects).
 *   - Submit: calls auth.login(email, password) from the AuthContext.
 *   - Success: navigates to /.
 *   - Failure: shows "Invalid credentials" (single message — never reveals
 *     which field was wrong, per CD-8).
 *   - Submit button is disabled while the request is in-flight.
 *   - No workspace/tenant field — tenant is resolved from the subdomain.
 *   - No role selector — roles are server-side only (CD-3).
 */

import * as React from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { Building2, Lock } from 'lucide-react';
import { decodeUxSuccessResult } from '@kb-labs/core-platform/ux-result';
import {
  UIAlert,
  UIAuthShell,
  UIButton,
  UIForm,
  UIFormItem,
  UIInput,
  UIInputPassword,
  useUIForm,
} from '@kb-labs/studio-ui-kit';
import { useAuth } from '@/auth/auth-provider';
import { useLocale } from '@kb-labs/studio-hooks';
import styles from './login-page.module.css';

interface LoginFormValues {
  email: string;
  password: string;
}

// ── Provider types ────────────────────────────────────────────────────────────

interface AuthProvider {
  id: string;
  kind: 'password' | string;
}

// ── Component ─────────────────────────────────────────────────────────────────

export function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const auth = useAuth();
  const { t } = useLocale();

  // Destination after successful auth: the protected page that redirected here
  // (passed via React Router state by RequireAuth), or '/' as fallback.
  const from = (() => {
    const target = (location.state as { from?: { pathname?: string; search?: string; hash?: string } } | null)?.from;
    if (!target?.pathname) {
      return '/';
    }
    return `${target.pathname}${target.search ?? ''}${target.hash ?? ''}`;
  })();

  const { login } = auth;

  const [form] = useUIForm<LoginFormValues>();
  const [providers, setProviders] = React.useState<AuthProvider[]>([]);
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);

  // Auto-navigate when auth resolves to authenticated (handles transparent
  // token refresh: RequireAuth sends the user here while loading, auth-provider
  // completes the refresh in the background, then we go back to `from`).
  React.useEffect(() => {
    if (auth.status === 'authenticated') {
      navigate(from, { replace: true });
    }
  }, [auth.status, navigate, from]);

  // Load available providers on mount.
  React.useEffect(() => {
    fetch('/api/auth/providers', { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : Promise.resolve([])))
      .then((data: unknown) => {
        // The gateway returns `{ providers: [...] }` (see gateway user-routes
        // GET /auth/providers), wrapped by the Gateway success boundary. Keep
        // accepting the unwrapped route shape for development servers.
        const payload = data && typeof data === 'object' && (data as { ok?: unknown }).ok === true
          ? decodeUxSuccessResult<unknown>(data)
          : data;
        const list = Array.isArray(payload)
          ? payload
          : Array.isArray((payload as { providers?: unknown })?.providers)
            ? (payload as { providers: unknown[] }).providers
            : [];
        setProviders(list as AuthProvider[]);
      })
      .catch(() => {
        // Providers endpoint is best-effort; default to showing password form.
        setProviders([{ id: 'email-password', kind: 'password' }]);
      });
  }, []);

  const handleSubmit = async (values: LoginFormValues) => {
    setError(null);
    setLoading(true);
    try {
      await login(values.email, values.password);
      navigate(from, { replace: true });
    } catch {
      setError(t('auth.invalidCredentials', undefined, 'Invalid credentials'));
    } finally {
      setLoading(false);
    }
  };

  // Show password form if any provider has kind='password', or if providers
  // haven't loaded yet (default to password form so the page isn't blank).
  const showPasswordForm =
    providers.length === 0 || providers.some((p) => p.kind === 'password');

  // Redirect (OAuth/OIDC) providers render as "Continue with {id}" links.
  const redirectProviders = providers.filter((p) => p.kind === 'redirect');

  return (
    <UIAuthShell
      title={t('auth.title', undefined, 'Welcome back')}
      description={t('auth.subtitle', undefined, 'Access is invite-only — ask your workspace admin for credentials.')}
      maxWidth={392}
    >
      {/* Password form */}
      {showPasswordForm && (
        <UIForm
          aria-label="login form"
          form={form}
          layout="vertical"
          requiredMark={false}
          onFinish={(values) => { void handleSubmit(values); }}
        >
          <div className={styles.fieldWrap}>
            <UIFormItem
              className={styles.field}
              label={t('auth.email', undefined, 'Email')}
              name="email"
              rules={[
                { required: true, message: t('auth.emailRequired', undefined, 'Email is required') },
                { type: 'email', message: t('auth.emailInvalid', undefined, 'Enter a valid email address') },
              ]}
            >
              <UIInput id="email" type="email" autoComplete="email" size="middle" />
            </UIFormItem>
          </div>

          <div className={styles.fieldWrap}>
            <UIFormItem
              className={styles.field}
              label={t('auth.password', undefined, 'Password')}
              name="password"
              rules={[{ required: true, message: t('auth.passwordRequired', undefined, 'Password is required') }]}
            >
              <UIInputPassword id="password" autoComplete="current-password" size="middle" />
            </UIFormItem>
          </div>

          {/* Error message */}
          {error && (
            <div className={styles.error}>
              <UIAlert variant="error" message={error} showIcon />
            </div>
          )}

          {/* Submit */}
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

      {/* Divider between password form and redirect providers */}
      {showPasswordForm && (
        <div aria-hidden="true" className={styles.divider}>
          {t('auth.or', undefined, 'or')}
        </div>
      )}

      {/* Redirect (OAuth/OIDC) providers */}
      {redirectProviders.map((p) => (
        <a
          key={p.id}
          href={`/api/auth/oauth/${p.id}/start`}
          className={styles.providerLink}
        >
          <Building2 size={16} aria-hidden="true" />
          {t('auth.continueWith', { provider: p.id }, 'Continue with {provider}')}
        </a>
      ))}

      {/* SSO — planned, not wired up yet: shown disabled to signal the
          upcoming corporate-identity login path (Okta/Azure AD/etc). */}
      <button
        type="button"
        disabled
        className={styles.providerLinkDisabled}
        title={t('auth.ssoComingSoon', undefined, 'Coming soon')}
      >
        <Building2 size={16} aria-hidden="true" />
        {t('auth.continueWithSso', undefined, 'Continue with corporate SSO')}
        <span className={styles.soonBadge}>
          <Lock size={10} aria-hidden="true" />
          {t('auth.soon', undefined, 'Soon')}
        </span>
      </button>
    </UIAuthShell>
  );
}
