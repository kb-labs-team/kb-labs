/**
 * @module @kb-labs/studio-app/auth/auth-provider
 *
 * Real auth provider for Studio (ADR-0020, evolved in ADR-0063 for dynamic
 * credential adapters, proxy-managed logout, break-glass session refresh,
 * wildcard `*`, and race-free project-scoped permission switching).
 */

import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import { WILDCARD_PERMISSION, type Permission } from '@kb-labs/core-contracts';
import { authUrl } from './api-base.js';
import { readGatewaySuccess } from './gateway-client.js';

// ── Public user & login/logout types ──────────────────────────────────────────

export interface AuthCapabilities {
  manageRoles: boolean;
  manageApiTokens: boolean;
  manageUsers: boolean;
  manageSessions: boolean;
  viewAuthProviders?: boolean;
  manageAuthProviders?: boolean;
  manageIdpMappings?: boolean;
}

export interface AccountWarning {
  code: 'email_collision' | string;
  providerNamespaceId?: string;
  message?: string;
}

export interface PublicUser {
  userId: string;
  email: string;
  tenantId: string;
  /** Present on machine identities returned by /auth/me, absent for human sessions. */
  namespaceId?: string;
  /** Explicit server-derived access mode (`local` vs `secured`). */
  accessMode?: 'local' | 'secured';
  /** Explicit server-derived principal kind. */
  principalKind?: 'local' | 'human' | 'pat' | 'machine';
  /** Whether this user is the tenant's root Owner. */
  isOwner?: boolean;
  /** Epoch ms until which Owner step-up reauthentication remains valid, or null. */
  ownerStepUpUntil?: number | null;
  /** Whether the user has an email-password credential set. */
  hasPassword?: boolean;
  /** Active account warnings (e.g. `email_collision` pending manual linking). */
  accountWarnings?: AccountWarning[];
  /** Server-derived management capabilities (never inferred from username). */
  capabilities?: AuthCapabilities;
}

export type GrantedPermission = Permission | (string & {});

export interface CredentialsLoginInput {
  providerId: string;
  credentials: Record<string, string>;
}

export interface LogoutResult {
  upstreamLogoutUrl?: string;
  proxyManaged?: boolean;
}

export type LoginFn = (
  emailOrInput: string | CredentialsLoginInput,
  password?: string,
) => Promise<void>;

// ── Auth state ────────────────────────────────────────────────────────────────

export type AuthStatus = 'loading' | 'authenticated' | 'anonymous';

interface SharedAuthFields {
  permissions: Set<GrantedPermission>;
  login: LoginFn;
  logout: () => Promise<LogoutResult | void>;
  /** Refresh effective permissions (optionally scoped to `projectId`) with race-free cancellation. */
  refreshPermissions?: (projectId?: string | null) => Promise<void>;
  /** Re-validate `/auth/me` and permissions after external auth or `/recover` session minting. */
  refreshSession?: () => Promise<void>;
  /** True while a project-switch permission request is in flight so stale plugin controls never flash. */
  isProjectPermissionsLoading?: boolean;
  /** True when ADR-0063 RBAC v2 (`policyRevision`, `plugin:*`, or `*`) is active for this session. */
  enforcePluginAccess?: boolean;
  /** Authoritative monotonic policy revision returned by `/auth/permissions`. */
  policyRevision?: number;
  /** Active project scope currently reflected in `permissions`. */
  activePermissionsProjectId?: string | null;
  /** Set when a trusted proxy session responded `{ proxyManaged: true }` on logout (`S-398.15`). */
  proxyLogoutNotice?: boolean;
  clearProxyLogoutNotice?: () => void;
}

interface LoadingState extends SharedAuthFields {
  status: 'loading';
  user?: undefined;
}

export interface AuthenticatedState extends SharedAuthFields {
  status: 'authenticated';
  user: PublicUser;
}

interface AnonymousState extends SharedAuthFields {
  status: 'anonymous';
  user?: undefined;
}

export type AuthState = LoadingState | AuthenticatedState | AnonymousState;

// ── Context ───────────────────────────────────────────────────────────────────

export const AuthContext = createContext<AuthState | null>(null);

// ── Provider ──────────────────────────────────────────────────────────────────

export interface AuthProviderProps {
  children: ReactNode;
  /** Optional persisted project ID so initial boot fetches project-scoped permissions once. */
  initialProjectId?: string | null;
  /** Override fetch for testing. Defaults to globalThis.fetch. */
  _fetch?: typeof fetch;
  /** Override cookie reader for testing. Defaults to document.cookie. */
  _getCookie?: (name: string) => string | undefined;
  /** Override external browser redirect (e.g. `upstreamLogoutUrl`) for testing. */
  _onExternalRedirect?: (url: string) => void;
}

function defaultGetCookie(name: string): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const match = document.cookie.match(
    new RegExp(`(?:^|; )${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=([^;]*)`),
  );
  return match ? decodeURIComponent(match[1]!) : undefined;
}

function defaultExternalRedirect(url: string): void {
  if (typeof window !== 'undefined' && typeof window.location?.assign === 'function') {
    window.location.assign(url);
  }
}

interface LoadedPermissionsPayload {
  permissions: Set<GrantedPermission>;
  policyRevision?: number;
  hasRbacV2Signal: boolean;
}

/**
 * Strip project-scoped plugin permissions (`plugin:*`) immediately when switching projects
 * so privileged controls from the previous project can never render during transition (`S-403.4`).
 * Preserves org-level permissions (e.g. `projects:read`, `users:read`) and wildcard `'*'` only if
 * re-confirmed by the incoming response (wildcard is also re-verified by the fresh fetch).
 */
const PROJECT_SCOPED_MUTATION_PERMISSIONS = new Set<string>([
  'plugins:write',
  'marketplace:read',
  'projects:write',
  'workflows:write',
  'project:members:manage',
  'project:automations:manage',
]);

function stripStaleProjectPermissions(previous: Set<GrantedPermission>): Set<GrantedPermission> {
  const next = new Set<GrantedPermission>();
  for (const perm of previous) {
    if (!perm.startsWith('plugin:') && perm !== WILDCARD_PERMISSION && !PROJECT_SCOPED_MUTATION_PERMISSIONS.has(perm)) {
      next.add(perm);
    }
  }
  return next;
}

function normalizeProjectId(projectId?: string | null): string | null {
  return typeof projectId === 'string' && projectId.trim().length > 0 ? projectId.trim() : null;
}

export function AuthProvider({
  children,
  initialProjectId = null,
  _fetch,
  _getCookie,
  _onExternalRedirect,
}: AuthProviderProps) {
  const getCookie = useMemo(() => _getCookie ?? defaultGetCookie, [_getCookie]);
  const onExternalRedirect = useMemo(
    () => _onExternalRedirect ?? defaultExternalRedirect,
    [_onExternalRedirect],
  );
  const fetchFn = useMemo<typeof fetch>(
    () => _fetch ?? ((...args) => globalThis.fetch(...args)),
    [_fetch],
  );

  const [status, setStatus] = useState<AuthStatus>('loading');
  const [user, setUser] = useState<PublicUser | undefined>(undefined);
  const [permissions, setPermissions] = useState<Set<GrantedPermission>>(new Set());
  const [policyRevision, setPolicyRevision] = useState<number | undefined>(undefined);
  const [enforcePluginAccess, setEnforcePluginAccess] = useState(false);
  const [isProjectPermissionsLoading, setIsProjectPermissionsLoading] = useState(false);
  const [activePermissionsProjectId, setActivePermissionsProjectId] = useState<string | null>(null);
  const [proxyLogoutNotice, setProxyLogoutNotice] = useState(false);

  const statusRef = useRef<AuthStatus>('loading');
  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  // Monotonic sequence counter + AbortController for race-free project permission switching (S-403.4).
  const permRequestSeqRef = useRef(0);
  const permAbortRef = useRef<AbortController | null>(null);
  const activeProjectIdRef = useRef<string | null>(normalizeProjectId(initialProjectId));

  const cancelPendingPermissionRequest = useCallback(() => {
    if (permAbortRef.current) {
      permAbortRef.current.abort();
      permAbortRef.current = null;
    }
  }, []);

  // Cleanup any in-flight permission request on unmount.
  useEffect(() => cancelPendingPermissionRequest, [cancelPendingPermissionRequest]);

  const goAnonymous = useCallback(() => {
    cancelPendingPermissionRequest();
    permRequestSeqRef.current += 1;
    activeProjectIdRef.current = null;
    setStatus('anonymous');
    setUser(undefined);
    setPermissions(new Set());
    setPolicyRevision(undefined);
    setEnforcePluginAccess(false);
    setIsProjectPermissionsLoading(false);
    setActivePermissionsProjectId(null);
  }, [cancelPendingPermissionRequest]);

  const fetchPermissionsPayload = useCallback(
    async (
      projectId?: string | null,
      signal?: AbortSignal,
    ): Promise<LoadedPermissionsPayload> => {
      const normalizedProjectId =
        typeof projectId === 'string' && projectId.trim().length > 0 ? projectId.trim() : null;
      const endpoint = normalizedProjectId
        ? authUrl(`/auth/permissions?projectId=${encodeURIComponent(normalizedProjectId)}`)
        : authUrl('/auth/permissions');

      const res = await fetchFn(endpoint, {
        credentials: 'include',
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        return { permissions: new Set(), hasRbacV2Signal: false };
      }
      const data = await readGatewaySuccess<{
        permissions?: string[];
        policyRevision?: number;
      }>(res);
      const list = Array.isArray(data?.permissions) ? data.permissions : [];
      const hasRbacV2Signal =
        typeof data?.policyRevision === 'number' ||
        list.some((entry) => entry === WILDCARD_PERMISSION || entry.startsWith('plugin:'));
      return {
        permissions: new Set(list as GrantedPermission[]),
        policyRevision: typeof data?.policyRevision === 'number' ? data.policyRevision : undefined,
        hasRbacV2Signal,
      };
    },
    [fetchFn],
  );

  const refreshPermissions = useCallback(
    async (projectId?: string | null): Promise<void> => {
      const normalizedProjectId =
        typeof projectId === 'string' && projectId.trim().length > 0 ? projectId.trim() : null;

      cancelPendingPermissionRequest();
      const seq = ++permRequestSeqRef.current;
      const controller = new AbortController();
      permAbortRef.current = controller;

      const projectChanged = activeProjectIdRef.current !== normalizedProjectId;
      activeProjectIdRef.current = normalizedProjectId;

      if (projectChanged) {
        setIsProjectPermissionsLoading(true);
        setPermissions((prev) => stripStaleProjectPermissions(prev));
      }

      try {
        const payload = await fetchPermissionsPayload(normalizedProjectId, controller.signal);
        if (controller.signal.aborted || seq !== permRequestSeqRef.current) {
          return;
        }
        setPermissions(payload.permissions);
        if (payload.policyRevision !== undefined) {
          setPolicyRevision(payload.policyRevision);
        }
        if (payload.hasRbacV2Signal) {
          setEnforcePluginAccess(true);
        }
        setActivePermissionsProjectId(normalizedProjectId);
        setIsProjectPermissionsLoading(false);
      } catch {
        if (controller.signal.aborted || seq !== permRequestSeqRef.current) {
          return;
        }
        setPermissions(new Set());
        setActivePermissionsProjectId(normalizedProjectId);
        setIsProjectPermissionsLoading(false);
      } finally {
        if (permAbortRef.current === controller) {
          permAbortRef.current = null;
        }
      }
    },
    [cancelPendingPermissionRequest, fetchPermissionsPayload],
  );

  const refreshSession = useCallback(async (): Promise<void> => {
    cancelPendingPermissionRequest();
    const seq = ++permRequestSeqRef.current;
    try {
      let res = await fetchFn(authUrl('/auth/me'), { credentials: 'include' });
      if (seq !== permRequestSeqRef.current) return;

      if (res.status === 401) {
        const refreshRes = await fetchFn(authUrl('/auth/refresh'), {
          method: 'POST',
          credentials: 'include',
        });
        if (seq !== permRequestSeqRef.current) return;
        if (!refreshRes.ok) {
          goAnonymous();
          return;
        }
        res = await fetchFn(authUrl('/auth/me'), { credentials: 'include' });
        if (seq !== permRequestSeqRef.current) return;
      }

      if (!res.ok) {
        goAnonymous();
        return;
      }

      const userData = await readGatewaySuccess<PublicUser>(res);
      if (seq !== permRequestSeqRef.current) return;

      const targetProjectId = activeProjectIdRef.current;
      const payload = await fetchPermissionsPayload(targetProjectId).catch(() => ({
        permissions: new Set<GrantedPermission>(),
        policyRevision: undefined,
        hasRbacV2Signal: false,
      }));
      if (seq !== permRequestSeqRef.current) return;

      setProxyLogoutNotice(false);
      setUser(userData);
      setPermissions(payload.permissions);
      setPolicyRevision(payload.policyRevision);
      setEnforcePluginAccess(payload.hasRbacV2Signal);
      setActivePermissionsProjectId(targetProjectId);
      setIsProjectPermissionsLoading(false);
      setStatus('authenticated');
    } catch {
      if (seq === permRequestSeqRef.current) {
        goAnonymous();
      }
    }
  }, [cancelPendingPermissionRequest, fetchFn, fetchPermissionsPayload, goAnonymous]);

  // ── Mount: check session ──────────────────────────────────────────────────

  useEffect(() => {
    let cancelled = false;
    const mountSeq = ++permRequestSeqRef.current;

    (async () => {
      try {
        let res = await fetchFn(authUrl('/auth/me'), { credentials: 'include' });
        if (cancelled) return;

        if (res.status === 401) {
          const refreshRes = await fetchFn(authUrl('/auth/refresh'), {
            method: 'POST',
            credentials: 'include',
          });
          if (cancelled) return;

          if (!refreshRes.ok) {
            goAnonymous();
            return;
          }

          res = await fetchFn(authUrl('/auth/me'), { credentials: 'include' });
          if (cancelled) return;
        }

        if (!res.ok) {
          goAnonymous();
          return;
        }

        const userData = await readGatewaySuccess<PublicUser>(res);
        if (cancelled) return;

        const targetProjectId = activeProjectIdRef.current;
        const payload = await fetchPermissionsPayload(targetProjectId).catch(() => ({
          permissions: new Set<GrantedPermission>(),
          policyRevision: undefined,
          hasRbacV2Signal: false,
        }));
        if (cancelled || mountSeq !== permRequestSeqRef.current) return;

        setUser(userData);
        setPermissions(payload.permissions);
        setPolicyRevision(payload.policyRevision);
        setEnforcePluginAccess(payload.hasRbacV2Signal);
        setActivePermissionsProjectId(targetProjectId);
        setIsProjectPermissionsLoading(false);
        setStatus('authenticated');
      } catch {
        if (!cancelled) goAnonymous();
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [fetchFn, fetchPermissionsPayload, goAnonymous]);

  // ── auth:unauthenticated event ────────────────────────────────────────────

  useEffect(() => {
    const handler = () => {
      if (statusRef.current === 'loading') return;
      goAnonymous();
    };
    window.addEventListener('auth:unauthenticated', handler);
    return () => window.removeEventListener('auth:unauthenticated', handler);
  }, [goAnonymous]);

  // ── Actions ───────────────────────────────────────────────────────────────

  const login = useCallback<LoginFn>(
    async (emailOrInput, password): Promise<void> => {
      const requestBody =
        typeof emailOrInput === 'string'
          ? { email: emailOrInput, password: password ?? '' }
          : {
              providerId: emailOrInput.providerId,
              credentials: emailOrInput.credentials,
              ...(typeof emailOrInput.credentials.email === 'string' &&
              typeof emailOrInput.credentials['password'] === 'string'
                ? {
                    email: emailOrInput.credentials.email,
                    ['password']: emailOrInput.credentials['password'],
                  }
                : {}),
            };

      const res = await fetchFn(authUrl('/auth/login'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      });

      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw Object.assign(
          new Error(typeof body.error === 'string' ? body.error : 'Login failed'),
          { status: res.status },
        );
      }

      const rawUser = await readGatewaySuccess<PublicUser | { ok?: boolean; user?: PublicUser }>(res);
      let userData: PublicUser;
      if (rawUser && typeof rawUser === 'object' && 'userId' in rawUser && typeof rawUser.userId === 'string') {
        userData = rawUser;
      } else if (
        rawUser &&
        typeof rawUser === 'object' &&
        'user' in rawUser &&
        rawUser.user &&
        typeof rawUser.user.userId === 'string'
      ) {
        userData = rawUser.user;
      } else {
        const meRes = await fetchFn(authUrl('/auth/me'), { credentials: 'include' });
        if (!meRes.ok) {
          throw new Error('Failed to load authenticated session');
        }
        userData = await readGatewaySuccess<PublicUser>(meRes);
      }

      cancelPendingPermissionRequest();
      const seq = ++permRequestSeqRef.current;
      const targetProjectId = activeProjectIdRef.current;
      const payload = await fetchPermissionsPayload(targetProjectId).catch(() => ({
        permissions: new Set<GrantedPermission>(),
        policyRevision: undefined,
        hasRbacV2Signal: false,
      }));
      if (seq !== permRequestSeqRef.current) return;

      setProxyLogoutNotice(false);
      setUser(userData);
      setPermissions(payload.permissions);
      setPolicyRevision(payload.policyRevision);
      setEnforcePluginAccess(payload.hasRbacV2Signal);
      setActivePermissionsProjectId(targetProjectId);
      setIsProjectPermissionsLoading(false);
      setStatus('authenticated');
    },
    [cancelPendingPermissionRequest, fetchFn, fetchPermissionsPayload],
  );

  const logout = useCallback(async (): Promise<LogoutResult> => {
    const csrfToken = getCookie('kb_csrf');
    let result: LogoutResult = {};
    try {
      const res = await fetchFn(authUrl('/auth/logout'), {
        method: 'POST',
        credentials: 'include',
        headers: csrfToken ? { 'X-CSRF-Token': csrfToken } : {},
      });
      if (res && typeof res.json === 'function') {
        const raw = (await res.json().catch(() => null)) as
          | { ok?: boolean; data?: LogoutResult; upstreamLogoutUrl?: string; proxyManaged?: boolean }
          | null;
        const payload = raw && typeof raw === 'object' && raw.data ? raw.data : raw;
        if (payload && typeof payload === 'object') {
          if (typeof payload.upstreamLogoutUrl === 'string' && payload.upstreamLogoutUrl.trim()) {
            result = { ...result, upstreamLogoutUrl: payload.upstreamLogoutUrl.trim() };
          }
          if (payload.proxyManaged === true) {
            result = { ...result, proxyManaged: true };
          }
        }
      }
    } finally {
      if (result.proxyManaged) {
        setProxyLogoutNotice(true);
      }
      goAnonymous();
    }

    if (result.upstreamLogoutUrl) {
      onExternalRedirect(result.upstreamLogoutUrl);
    }

    return result;
  }, [fetchFn, getCookie, goAnonymous, onExternalRedirect]);

  const clearProxyLogoutNotice = useCallback(() => {
    setProxyLogoutNotice(false);
  }, []);

  // ── Render ────────────────────────────────────────────────────────────────

  const sharedFields: SharedAuthFields = {
    permissions,
    login,
    logout,
    refreshPermissions,
    refreshSession,
    isProjectPermissionsLoading,
    enforcePluginAccess,
    policyRevision,
    activePermissionsProjectId,
    proxyLogoutNotice,
    clearProxyLogoutNotice,
  };

  const value: AuthState =
    status === 'authenticated' && user
      ? { status, user, ...sharedFields }
      : status === 'loading'
        ? { status: 'loading', ...sharedFields }
        : { status: 'anonymous', ...sharedFields };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// ── Hooks ─────────────────────────────────────────────────────────────────────

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}

/** Returns true if the current user holds `permission` or wildcard `'*'` (ADR-0063). */
export function useCan(permission: GrantedPermission): boolean {
  const { permissions } = useAuth();
  return permissions.has(WILDCARD_PERMISSION) || permissions.has(permission);
}
