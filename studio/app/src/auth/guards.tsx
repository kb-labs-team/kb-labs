/**
 * @module @kb-labs/studio-app/auth/guards
 *
 * Route guards for Studio authentication (ADR-0020, Phase 2.3).
 *
 *   <RequireAuth>       – redirects to /login when anonymous or loading
 *   <RequirePermission> – shows 403 page when authenticated user lacks a permission
 *
 * Both guards read from AuthContext (exported from auth-provider.tsx).
 * Tests can wrap with <AuthContext.Provider value={mockAuth}> to inject state
 * without spinning up a full AuthProvider (which requires a real fetch env).
 */

import { type ReactNode } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { WILDCARD_PERMISSION, type Permission } from '@kb-labs/core-contracts';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIButton } from '@kb-labs/studio-ui-kit';
import { useAuth, type GrantedPermission } from './auth-provider.js';

// Re-export so tests can inject mock auth state via <AuthContext.Provider>
// without importing from two different modules.
export { AuthContext } from './auth-provider.js';

// ── Forbidden page (403) ─────────────────────────────────────────────────────

export function ForbiddenPage() {
  const { t } = useLocale();
  return (
    <div
      data-testid="forbidden-page"
      style={{
        padding: '4rem 1.5rem',
        textAlign: 'center',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 12,
      }}
    >
      <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, color: 'var(--text-primary)' }}>
        {t('error.forbiddenTitle', undefined, '403 — Forbidden')}
      </h1>
      <p style={{ margin: 0, maxWidth: 420, color: 'var(--text-secondary)' }}>
        {t('error.forbiddenMessage', undefined, 'You do not have permission to view this page.')}
      </p>
      <div style={{ marginTop: 8 }}>
        <Link to="/">
          <UIButton variant="primary">
            {t('error.backToHome', undefined, 'Back to home')}
          </UIButton>
        </Link>
      </div>
    </div>
  );
}

// ── RequireAuth ───────────────────────────────────────────────────────────────

export interface RequireAuthProps {
  children: ReactNode;
  /** Override redirect path. Defaults to /login. */
  loginPath?: string;
}

/**
 * Wraps children that require an authenticated session.
 *
 * - `loading`       → renders null (blank screen while session check is in
 *   flight; prevents a flash of the /login page on every cold load)
 * - `anonymous`     → Navigate to /login (with { from: location } state so
 *   LoginPage can navigate back after login completes)
 * - `authenticated` → renders children
 *
 * AUTH-05 (transparent token refresh): the E2E test synchronises on
 * `page.waitForResponse('/auth/me')` instead of a URL bounce, so this
 * guard no longer needs to redirect during loading.
 */
export function RequireAuth({ children, loginPath = '/login' }: RequireAuthProps) {
  const auth = useAuth();
  const location = useLocation();

  if (auth.status === 'loading') {
    return null;
  }

  if (auth.status === 'anonymous') {
    const target =
      loginPath === '/login' && auth.proxyLogoutNotice
        ? '/login?logout=proxy-managed'
        : loginPath;
    return <Navigate to={target} replace state={{ from: location }} />;
  }

  return <>{children}</>;
}


// ── RequirePermission ─────────────────────────────────────────────────────────

export interface RequirePermissionProps {
  /** The permission string the current user must have (wildcard `'*'` also satisfies). */
  permission: GrantedPermission;
  children: ReactNode;
  /** Custom element to render when permission is denied. Defaults to <ForbiddenPage>. */
  fallback?: ReactNode;
}

/**
 * Wraps children that require a specific permission.
 * Internally wraps with <RequireAuth> so unauthenticated users are always
 * redirected before the permission check runs.
 *
 * - Not authenticated → RequireAuth handles (loading or redirect)
 * - Authenticated, lacks permission → renders fallback (default: <ForbiddenPage>)
 * - Authenticated, has permission → renders children
 */
export function RequirePermission({ permission, children, fallback }: RequirePermissionProps) {
  return (
    <RequireAuth>
      <PermissionCheck permission={permission} fallback={fallback}>
        {children}
      </PermissionCheck>
    </RequireAuth>
  );
}

/** Inner component — only reached when auth.status === 'authenticated'. */
function PermissionCheck({
  permission,
  children,
  fallback,
}: {
  permission: GrantedPermission;
  children: ReactNode;
  fallback?: ReactNode;
}) {
  const auth = useAuth();
  if (auth.status === 'authenticated' && auth.isProjectPermissionsLoading) {
    return null;
  }
  const allowed =
    auth.permissions.has(WILDCARD_PERMISSION) || auth.permissions.has(permission as Permission);

  if (!allowed) {
    return <>{fallback ?? <ForbiddenPage />}</>;
  }

  return <>{children}</>;
}

