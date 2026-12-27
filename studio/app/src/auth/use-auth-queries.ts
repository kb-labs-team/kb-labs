/**
 * @module @kb-labs/studio-app/auth/use-auth-queries
 *
 * Typed TanStack Query hooks and runtime response normalizers for Studio
 * IAM and account endpoints. Replaces ad-hoc `authClient.fetch<T>` casts
 * with shared caching, invalidation, and envelope validation so shape
 * mismatches like `{ sessions: [...] }` vs `SessionFamily[]` fail loudly
 * in tests rather than silently rendering blank pages.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { authClient } from './shared-client.js';

export const authQueryKeys = {
  all: ['auth'] as const,
  sessions: () => ['auth', 'sessions'] as const,
  tokens: () => ['auth', 'tokens'] as const,
  tokenProfiles: () => ['auth', 'token-profiles'] as const,
  rbacCatalog: () => ['auth', 'rbac-catalog'] as const,
  users: () => ['auth', 'users'] as const,
  invites: () => ['auth', 'invites'] as const,
  roles: () => ['auth', 'roles'] as const,
  platformApps: () => ['auth', 'platform-apps'] as const,
  projectAccess: (projectId: string) => ['auth', 'project-access', projectId] as const,
};

// ── Shared Envelope Helpers ──────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function unwrapEnvelope(raw: unknown): unknown {
  if (isRecord(raw) && 'ok' in raw && 'data' in raw) {
    return raw.data;
  }
  return raw;
}

function extractList<T>(raw: unknown, key: string): T[] {
  const payload = unwrapEnvelope(raw);
  if (Array.isArray(payload)) {
    return payload as T[];
  }
  if (isRecord(payload) && Array.isArray(payload[key])) {
    return payload[key] as T[];
  }
  return [];
}

// ── Runtime Normalizers (tested against real Gateway response shapes) ────────

export interface SessionFamilyRecord {
  familyId: string;
  userAgent?: string;
  ipFirst: string;
  lastUsedAt: string;
  isCurrent: boolean;
}

export function normalizeSessionsList(raw: unknown): SessionFamilyRecord[] {
  return extractList<SessionFamilyRecord>(raw, 'sessions')
    .filter((item): item is SessionFamilyRecord => isRecord(item) && typeof item.familyId === 'string')
    .map((item) => ({
      ...item,
      userAgent: typeof item.userAgent === 'string' ? item.userAgent : '',
    }));
}

export interface ApiTokenRecord {
  tokenId: string;
  name: string;
  issuedAt: number;
  expiresAt?: number;
  revokedAt?: number;
  realm?: 'local' | 'secured';
  allowedProjectIds?: string[] | null;
  allowedPermissions?: string[] | null;
  profileId?: string;
  purpose?: 'ci' | 'mcp' | 'agent' | 'cli';
}

export function normalizeApiTokensList(raw: unknown): ApiTokenRecord[] {
  return extractList<ApiTokenRecord>(raw, 'tokens');
}

export function normalizeUsersList<T = Record<string, unknown>>(raw: unknown): T[] {
  return extractList<T>(raw, 'users');
}

export function normalizeInvitesList<T = Record<string, unknown>>(raw: unknown): T[] {
  return extractList<T>(raw, 'invites');
}

export function normalizeRolesList<T = Record<string, unknown>>(raw: unknown): T[] {
  return extractList<T>(raw, 'roles');
}

export function normalizePlatformAppsList<T = Record<string, unknown>>(raw: unknown): T[] {
  return extractList<T>(raw, 'apps');
}

export function normalizeProjectAccess<T extends { members?: unknown[] }>(raw: unknown): T {
  const payload = unwrapEnvelope(raw);
  if (isRecord(payload)) {
    return {
      ...payload,
      members: Array.isArray(payload.members) ? payload.members : [],
    } as T;
  }
  return { members: [] } as unknown as T;
}

// ── Sessions ─────────────────────────────────────────────────────────────────

export function useSessionsQuery() {
  return useQuery({
    queryKey: authQueryKeys.sessions(),
    queryFn: async () => normalizeSessionsList(await authClient.fetch<unknown>('/auth/sessions')),
    staleTime: 10_000,
  });
}

export function useRevokeSessionMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (familyId: string) =>
      authClient.fetch<unknown>(`/auth/sessions/${encodeURIComponent(familyId)}/revoke`, {
        method: 'POST',
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: authQueryKeys.sessions() });
    },
  });
}

export function useRevokeAllSessionsMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      authClient.fetch<unknown>('/auth/sessions/revoke-all', { method: 'POST' }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: authQueryKeys.sessions() });
    },
  });
}

// ── API Tokens ───────────────────────────────────────────────────────────────

export function useApiTokensQuery() {
  return useQuery({
    queryKey: authQueryKeys.tokens(),
    queryFn: async () => normalizeApiTokensList(await authClient.fetch<unknown>('/auth/tokens')),
    staleTime: 10_000,
  });
}

export function useCreateApiTokenMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: Record<string, unknown>) =>
      authClient.fetch<{ token: string }>('/auth/tokens', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: authQueryKeys.tokens() });
    },
  });
}

export function useRevokeApiTokenMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (tokenId: string) =>
      authClient.fetch<unknown>(`/auth/tokens/${encodeURIComponent(tokenId)}/revoke`, {
        method: 'POST',
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: authQueryKeys.tokens() });
    },
  });
}

// ── Users / Invites / Roles / Platform Apps / Project Access ─────────────────

export function useAdminUsersQuery<T = Record<string, unknown>>(enabled = true) {
  return useQuery({
    queryKey: authQueryKeys.users(),
    enabled,
    queryFn: async () => normalizeUsersList<T>(await authClient.fetch<unknown>('/auth/users')),
    staleTime: 10_000,
  });
}

export function useAdminInvitesQuery<T = Record<string, unknown>>(enabled = true) {
  return useQuery({
    queryKey: authQueryKeys.invites(),
    enabled,
    queryFn: async () => normalizeInvitesList<T>(await authClient.fetch<unknown>('/auth/invites')),
    staleTime: 10_000,
  });
}

export function useAdminRolesQuery<T = Record<string, unknown>>(enabled = true) {
  return useQuery({
    queryKey: authQueryKeys.roles(),
    enabled,
    queryFn: async () => normalizeRolesList<T>(await authClient.fetch<unknown>('/auth/roles')),
    staleTime: 10_000,
  });
}

export function usePlatformAppsQuery<T = Record<string, unknown>>(enabled = true) {
  return useQuery({
    queryKey: authQueryKeys.platformApps(),
    enabled,
    queryFn: async () => normalizePlatformAppsList<T>(await authClient.fetch<unknown>('/auth/apps')),
    staleTime: 10_000,
  });
}

export function useProjectAccessQuery<T extends { members?: unknown[] }>(
  projectId: string | undefined,
  enabled = true,
) {
  return useQuery({
    queryKey: authQueryKeys.projectAccess(projectId ?? ''),
    enabled: Boolean(projectId) && enabled,
    queryFn: async () =>
      normalizeProjectAccess<T>(
        await authClient.fetch<unknown>(`/v1/projects/${encodeURIComponent(projectId!)}/access`),
      ),
    staleTime: 10_000,
  });
}

// ── Single-flight 401 refresh fetch adapter for @kb-labs/studio-hooks ────────

let refreshInFlight: Promise<boolean> | null = null;

async function refreshSessionOnce(): Promise<boolean> {
  if (!refreshInFlight) {
    refreshInFlight = fetch('/api/auth/refresh', {
      method: 'POST',
      credentials: 'include',
    })
      .then((res) => {
        if (!res.ok && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('auth:unauthenticated'));
        }
        return res.ok;
      })
      .catch(() => false)
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return refreshInFlight;
}

function readCookie(name: string): string | undefined {
  if (typeof document === 'undefined') {
    return undefined;
  }
  const match = document.cookie.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : undefined;
}

function isSameOriginUrl(url: string): boolean {
  if (typeof window === 'undefined' || !window.location?.origin || window.location.origin === 'null') {
    return false;
  }
  try {
    const parsed = new URL(url, window.location.origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return parsed.origin === window.location.origin;
  } catch {
    return false;
  }
}

function rebuildRetryInit(url: string, init?: RequestInit): RequestInit {
  const merged: RequestInit = { ...init, credentials: 'include' };
  if (!isSameOriginUrl(url)) {
    return merged;
  }
  const method = (init?.method ?? 'GET').toUpperCase();
  const isMutating = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
  const freshCsrf = readCookie('kb_csrf');
  if (freshCsrf && (isMutating || (init?.headers && new Headers(init.headers).has('X-CSRF-Token')))) {
    const headers = new Headers(init?.headers);
    headers.set('X-CSRF-Token', freshCsrf);
    merged.headers = headers;
  }
  return merged;
}

export function authAwareFetchAdapter(url: string, init?: RequestInit): Promise<Response> {
  const execute = (reqInit?: RequestInit) => fetch(url, { ...reqInit, credentials: 'include' });
  return execute(init).then(async (res) => {
    if (res.status !== 401 || url.includes('/auth/refresh') || url.includes('/auth/login')) {
      return res;
    }
    const refreshed = await refreshSessionOnce();
    if (!refreshed) {
      return res;
    }
    return execute(rebuildRetryInit(url, init));
  });
}
