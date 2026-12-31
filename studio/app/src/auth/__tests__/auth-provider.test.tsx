/**
 * @vitest-environment jsdom
 *
 * Tests for AuthProvider and useAuth hook (ADR-0020, Phase 2.2).
 *
 * Coverage:
 *   - Mount: GET /api/auth/me → authenticated state (userId, email, tenantId)
 *   - Mount: GET /api/auth/me → 401 → anonymous state
 *   - Mount: GET /api/auth/permissions → permissions loaded into Set
 *   - login(email, password): POST /api/auth/login → state → authenticated
 *   - login fails: stays anonymous
 *   - logout(): POST /api/auth/logout → state → anonymous
 *   - auth:unauthenticated event → state → anonymous
 *   - No 'role' field in user (ADR-0020 CD-3)
 *   - localStorage.getItem('studio-user-role') NOT used (old fake auth removed)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, screen, waitFor, cleanup } from '@testing-library/react';
import React from 'react';
import { AuthProvider, useAuth, useCan } from '../auth-provider.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

const ME_RESPONSE = { userId: 'u1', email: 'alice@test.com', tenantId: 'kb-cloud' };
// Use string literals — test verifies behavior, not specific enum values.
const PERMS_RESPONSE = { permissions: ['users:read'] };
const success = <T,>(data: T) => ({ ok: true, data });

function mockFetch(responses: Record<string, { status: number; body: unknown }>) {
  return vi.fn((url: string) => {
    const match = Object.entries(responses).find(([k]) => url.includes(k));
    if (!match) {
      return Promise.resolve({
        ok: false,
        status: 404,
        json: () => Promise.resolve({}),
      });
    }
    const [, { status, body }] = match;
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(body),
    });
  });
}

// A test component that renders auth state for assertions.
function TestComponent() {
  const auth = useAuth();
  return (
    <div>
      <span data-testid="status">{auth.status}</span>
      {auth.status === 'authenticated' && (
        <>
          <span data-testid="userId">{auth.user.userId}</span>
          <span data-testid="email">{auth.user.email}</span>
          <span data-testid="tenantId">{auth.user.tenantId}</span>
          <span data-testid="namespaceId">{auth.user.namespaceId}</span>
          {/* Must NOT render role */}
          {'role' in auth.user && <span data-testid="role">ROLE_LEAKED</span>}
        </>
      )}
      <span data-testid="permCount">{auth.permissions.size}</span>
    </div>
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

afterEach(() => {
  // cleanup() is called globally by vitest-setup.ts
  vi.unstubAllGlobals();
});

describe('AuthProvider initial load', () => {
  it('opens a local machine session without prompting for login', async () => {
    vi.stubGlobal('fetch', mockFetch({
      '/api/auth/me': {
        status: 200,
        body: success({ userId: 'local-admin', email: 'local-admin', tenantId: 'local', namespaceId: 'local' }),
      },
      '/api/auth/permissions': {
        status: 200,
        body: success({ permissions: ['platform-settings:read'] }),
      },
    }));

    render(
      <AuthProvider>
        <TestComponent />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe('authenticated'),
    );
    expect(screen.getByTestId('email').textContent).toBe('local-admin');
    expect(screen.getByTestId('namespaceId').textContent).toBe('local');
  });

  // case: S-020.3
  it('decodes the Gateway success envelope when restoring /api/auth/me', async () => {
    vi.stubGlobal('fetch', mockFetch({
      '/api/auth/me': { status: 200, body: success(ME_RESPONSE) },
      '/api/auth/permissions': { status: 200, body: success(PERMS_RESPONSE) },
    }));

    render(
      <AuthProvider>
        <TestComponent />
      </AuthProvider>,
    );

    expect(screen.getByTestId('status').textContent).toBe('loading');

    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe('authenticated'),
    );

    expect(screen.getByTestId('userId').textContent).toBe('u1');
    expect(screen.getByTestId('email').textContent).toBe('alice@test.com');
    expect(screen.getByTestId('tenantId').textContent).toBe('kb-cloud');
    expect(screen.queryByTestId('role')).toBeNull(); // No role field
  });

  // case: S-020.2
  it('sets status=anonymous for the gateway KB_AUTH_REQUIRED response from /api/auth/me', async () => {
    vi.stubGlobal('fetch', mockFetch({
      '/api/auth/me': {
        status: 401,
        body: {
          error: {
            code: 'KB_AUTH_REQUIRED',
            message: 'Authentication is required.',
            hint: 'Run "kb auth login".',
          },
        },
      },
      '/api/auth/permissions': { status: 401, body: {} },
    }));

    render(
      <AuthProvider>
        <TestComponent />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe('anonymous'),
    );
    expect(screen.getByTestId('permCount').textContent).toBe('0');
  });

  // case: S-106.6
  it('decodes the Gateway success envelope when loading permissions into Set', async () => {
    vi.stubGlobal('fetch', mockFetch({
      '/api/auth/me': { status: 200, body: success(ME_RESPONSE) },
      '/api/auth/permissions': {
        status: 200,
        body: success({ permissions: ['users:read', 'invites:read'] }),
      },
    }));

    render(
      <AuthProvider>
        <TestComponent />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('permCount').textContent).toBe('2'),
    );
  });

  it('does NOT read localStorage.studio-user-role (old fake auth removed)', async () => {
    localStorage.setItem('studio-user-role', 'admin');
    vi.stubGlobal('fetch', mockFetch({
      '/api/auth/me': { status: 401, body: {} },
      '/api/auth/permissions': { status: 401, body: {} },
    }));

    render(
      <AuthProvider>
        <TestComponent />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe('anonymous'),
    );
    // Status is anonymous despite localStorage having 'admin'
    expect(screen.getByTestId('status').textContent).toBe('anonymous');
  });
});

describe('login()', () => {
  // case: S-020.3
  it('transitions to authenticated on successful login', async () => {
    vi.stubGlobal('fetch', mockFetch({
      '/api/auth/me': { status: 401, body: {} },
      '/api/auth/permissions': { status: 401, body: {} },
      '/api/auth/login': { status: 200, body: success(ME_RESPONSE) },
    }));

    let authRef: ReturnType<typeof useAuth> | null = null;

    function Grabber() {
      authRef = useAuth();
      return <TestComponent />;
    }

    render(
      <AuthProvider>
        <Grabber />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe('anonymous'),
    );

    // Override fetch for subsequent calls after login
    vi.stubGlobal('fetch', mockFetch({
      '/api/auth/login': { status: 200, body: success(ME_RESPONSE) },
      '/api/auth/me': { status: 200, body: success(ME_RESPONSE) },
      '/api/auth/permissions': { status: 200, body: success(PERMS_RESPONSE) },
    }));

    await act(async () => {
      await authRef!.login('alice@test.com', 'Password123!');
    });

    expect(screen.getByTestId('status').textContent).toBe('authenticated');
    expect(screen.getByTestId('userId').textContent).toBe('u1');
  });

  it('stays anonymous when login POST returns 401', async () => {
    vi.stubGlobal('fetch', mockFetch({
      '/api/auth/me': { status: 401, body: {} },
      '/api/auth/permissions': { status: 401, body: {} },
      '/api/auth/login': { status: 401, body: { error: 'invalid_credentials' } },
    }));

    let authRef: ReturnType<typeof useAuth> | null = null;

    function Grabber() {
      authRef = useAuth();
      return <TestComponent />;
    }

    render(
      <AuthProvider>
        <Grabber />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe('anonymous'),
    );

    await expect(
      act(async () => { await authRef!.login('alice@test.com', 'wrong'); }),
    ).rejects.toBeDefined();

    expect(screen.getByTestId('status').textContent).toBe('anonymous');
  });
});

describe('logout()', () => {
  it('transitions to anonymous after logout', async () => {
    vi.stubGlobal('fetch', mockFetch({
      '/api/auth/me': { status: 200, body: success(ME_RESPONSE) },
      '/api/auth/permissions': { status: 200, body: success(PERMS_RESPONSE) },
      '/api/auth/logout': { status: 200, body: { ok: true } },
    }));

    let authRef: ReturnType<typeof useAuth> | null = null;

    function Grabber() {
      authRef = useAuth();
      return <TestComponent />;
    }

    render(
      <AuthProvider>
        <Grabber />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe('authenticated'),
    );

    await act(async () => { await authRef!.logout(); });

    expect(screen.getByTestId('status').textContent).toBe('anonymous');
    expect(screen.getByTestId('permCount').textContent).toBe('0');
  });

  it('sends X-CSRF-Token header on logout (double-submit CSRF)', async () => {
    const fakeCsrf = 'test-csrf-token-abc123';
    const logoutHeaders: Record<string, string>[] = [];

    const mockF = vi.fn((url: string, init?: RequestInit) => {
      // Capture headers on the logout call to verify CSRF injection.
      if (String(url).includes('/logout')) {
        logoutHeaders.push((init?.headers as Record<string, string>) ?? {});
      }
      const body = String(url).includes('/me')
        ? success(ME_RESPONSE)
        : String(url).includes('/permissions')
          ? success(PERMS_RESPONSE)
          : { ok: true };
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    }) as unknown as typeof fetch;

    vi.stubGlobal('fetch', mockF);

    let authRef: ReturnType<typeof useAuth> | null = null;
    function Grabber() { authRef = useAuth(); return <TestComponent />; }

    // _getCookie injects a known CSRF token for testing.
    render(
      <AuthProvider _getCookie={(name) => name === 'kb_csrf' ? fakeCsrf : undefined}>
        <Grabber />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe('authenticated'),
    );

    await act(async () => { await authRef!.logout(); });

    expect(logoutHeaders, 'logout was never called').toHaveLength(1);
    expect(
      logoutHeaders[0]?.['X-CSRF-Token'],
      'X-CSRF-Token header must be set on logout',
    ).toBe(fakeCsrf);
  });
});

describe('auth:unauthenticated event — loading guard', () => {
  it('ignores the event while status is loading (prevents premature /login redirect)', async () => {
    // Never resolve /api/auth/me — keeps status in 'loading' indefinitely.
    let resolveMe!: (v: unknown) => void;
    const neverResolve = vi.fn((url: string) => {
      if (url.includes('/api/auth/me')) {
        return new Promise((res) => { resolveMe = res; });
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', neverResolve);

    render(
      <AuthProvider>
        <TestComponent />
      </AuthProvider>,
    );

    // Status must be 'loading' while fetch hangs.
    expect(screen.getByTestId('status').textContent).toBe('loading');

    // Fire auth:unauthenticated — must be ignored during loading.
    act(() => {
      window.dispatchEvent(new CustomEvent('auth:unauthenticated'));
    });

    // Still loading (not bounced to anonymous).
    expect(screen.getByTestId('status').textContent).toBe('loading');

    // Now resolve the fetch — should authenticate normally.
    await act(async () => {
      resolveMe({
        ok: true,
        status: 200,
        json: () => Promise.resolve(success(ME_RESPONSE)),
      });
    });

    // The stub for permissions also needs to work now.
    vi.stubGlobal('fetch', mockFetch({
      '/api/auth/permissions': { status: 200, body: success(PERMS_RESPONSE) },
    }));

    // Ultimately lands on authenticated (not anonymous from the spurious event).
    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe('authenticated'),
    );
  });
});

describe('auth:unauthenticated event', () => {
  it('transitions to anonymous when event is dispatched', async () => {
    vi.stubGlobal('fetch', mockFetch({
      '/api/auth/me': { status: 200, body: success(ME_RESPONSE) },
      '/api/auth/permissions': { status: 200, body: success(PERMS_RESPONSE) },
    }));

    render(
      <AuthProvider>
        <TestComponent />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe('authenticated'),
    );

    act(() => {
      window.dispatchEvent(new CustomEvent('auth:unauthenticated'));
    });

    expect(screen.getByTestId('status').textContent).toBe('anonymous');
    expect(screen.getByTestId('permCount').textContent).toBe('0');
  });
});

// Regression test for issue #246: AuthProvider must build its endpoint URLs
// through the shared `authUrl()` helper, not hardcoded `/api/auth/...`
// literals — otherwise the single-source-of-truth path scheme silently
// drifts again. Mocking the module (rather than spying on the real export)
// avoids relying on ESM named exports being writable. This fails if
// AuthProvider reverts to inline string literals, since the mocked
// authUrl() would never be invoked and the fetch calls below would 404.
vi.mock('../api-base.js', () => ({
  authUrl: vi.fn((path: string) => `/api${path}`),
}));

describe('AuthProvider uses authUrl() (issue #246 regression)', () => {
  it('resolves me/permissions through authUrl(), not a hardcoded literal', async () => {
    const { authUrl } = await import('../api-base.js');

    vi.stubGlobal('fetch', mockFetch({
      '/api/auth/me': { status: 200, body: success(ME_RESPONSE) },
      '/api/auth/permissions': { status: 200, body: success(PERMS_RESPONSE) },
    }));

    render(
      <AuthProvider>
        <TestComponent />
      </AuthProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('status').textContent).toBe('authenticated'),
    );

    expect(authUrl).toHaveBeenCalledWith('/auth/me');
    expect(authUrl).toHaveBeenCalledWith('/auth/permissions');
  });
});

describe('ADR-0063 race-free project permission switching, wildcard useCan, & proxy logout', () => {
  // case: S-403.4
  it('aborts and discards delayed permission responses from an earlier project when switching rapidly', async () => {
    let resolveAlphaSlow!: (res: unknown) => void;
    let resolveBetaFast!: (res: unknown) => void;
    const signalsByProject = new Map<string, AbortSignal | undefined>();

    const customFetch = vi.fn((url: string, init?: RequestInit) => {
      if (url.includes('/auth/me')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(success(ME_RESPONSE)),
        });
      }
      if (url.includes('projectId=project-alpha')) {
        signalsByProject.set('project-alpha', init?.signal ?? undefined);
        return new Promise((resolve) => {
          resolveAlphaSlow = resolve;
        });
      }
      if (url.includes('projectId=project-beta')) {
        signalsByProject.set('project-beta', init?.signal ?? undefined);
        return new Promise((resolve) => {
          resolveBetaFast = resolve;
        });
      }
      // Initial unscoped /auth/permissions
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            success({
              permissions: [
                'projects:read',
                'plugin:@acme/release-pro:access',
                'plugin:@acme/release-pro:force-push',
              ],
              policyRevision: 1,
            }),
          ),
      });
    }) as unknown as typeof fetch;

    let authRef: ReturnType<typeof useAuth> | null = null;
    function Probe() {
      authRef = useAuth();
      const canForce = useCan('plugin:@acme/release-pro:force-push');
      return (
        <div>
          <span data-testid="status">{authRef.status}</span>
          <span data-testid="loading-proj">
            {String(Boolean(authRef.isProjectPermissionsLoading))}
          </span>
          <span data-testid="can-force">{String(canForce)}</span>
          <span data-testid="active-proj">{authRef.activePermissionsProjectId ?? 'none'}</span>
        </div>
      );
    }

    render(
      <AuthProvider _fetch={customFetch}>
        <Probe />
      </AuthProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('authenticated'));
    expect(screen.getByTestId('can-force').textContent).toBe('true');

    // Start switching to project-alpha (delayed), then immediately switch to project-beta (restricted)
    let pAlpha!: Promise<void>;
    let pBeta!: Promise<void>;
    act(() => {
      pAlpha = authRef!.refreshPermissions!('project-alpha');
    });
    // Stale plugin:* permissions must be stripped immediately while loading!
    expect(screen.getByTestId('loading-proj').textContent).toBe('true');
    expect(screen.getByTestId('can-force').textContent).toBe('false');

    act(() => {
      pBeta = authRef!.refreshPermissions!('project-beta');
    });
    // Request for project-alpha must have been aborted via AbortController
    expect(signalsByProject.get('project-alpha')?.aborted).toBe(true);

    // Resolve project-beta FIRST (restricted: no force-push)
    await act(async () => {
      resolveBetaFast({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            success({
              permissions: ['projects:read', 'plugin:@acme/release-pro:access'],
              policyRevision: 2,
            }),
          ),
      });
      await pBeta;
    });

    expect(screen.getByTestId('loading-proj').textContent).toBe('false');
    expect(screen.getByTestId('active-proj').textContent).toBe('project-beta');
    expect(screen.getByTestId('can-force').textContent).toBe('false');

    // Now resolve the late project-alpha response (which HAS force-push!) — must be discarded!
    await act(async () => {
      resolveAlphaSlow({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            success({
              permissions: [
                'projects:read',
                'plugin:@acme/release-pro:access',
                'plugin:@acme/release-pro:force-push',
              ],
              policyRevision: 1,
            }),
          ),
      });
      await pAlpha;
    });

    expect(screen.getByTestId('active-proj').textContent).toBe('project-beta');
    expect(screen.getByTestId('can-force').textContent).toBe('false');
  });

  // case: S-403.5
  it('honors wildcard "*" in useCan()', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch({
        '/api/auth/me': { status: 200, body: success(ME_RESPONSE) },
        '/api/auth/permissions': {
          status: 200,
          body: success({ permissions: ['*'], policyRevision: 1 }),
        },
      }),
    );

    function WildcardProbe() {
      const canManageRoles = useCan('iam:roles:manage');
      const canPluginForce = useCan('plugin:@acme/release-pro:force-push');
      return (
        <span data-testid="wildcard-ok">{String(canManageRoles && canPluginForce)}</span>
      );
    }

    render(
      <AuthProvider>
        <WildcardProbe />
      </AuthProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('wildcard-ok').textContent).toBe('true'));
  });

  // case: S-398.15
  it('redirects to upstreamLogoutUrl or sets proxyLogoutNotice on proxy-managed logout', async () => {
    const externalRedirect = vi.fn();
    const proxyFetch = mockFetch({
      '/api/auth/me': { status: 200, body: success(ME_RESPONSE) },
      '/api/auth/permissions': { status: 200, body: success(PERMS_RESPONSE) },
      '/api/auth/logout': {
        status: 200,
        body: success({ upstreamLogoutUrl: 'https://proxy.corp.test/logout' }),
      },
    }) as unknown as typeof fetch;

    let authRef: ReturnType<typeof useAuth> | null = null;
    function Grabber() {
      authRef = useAuth();
      return <span data-testid="notice">{String(Boolean(authRef.proxyLogoutNotice))}</span>;
    }

    const view = render(
      <AuthProvider _fetch={proxyFetch} _onExternalRedirect={externalRedirect}>
        <Grabber />
      </AuthProvider>,
    );

    await waitFor(() => expect(authRef?.status).toBe('authenticated'));
    await act(async () => {
      await authRef!.logout();
    });
    expect(externalRedirect).toHaveBeenCalledWith('https://proxy.corp.test/logout');
    view.unmount();

    // Now test proxyManaged: true without upstreamLogoutUrl
    const managedFetch = mockFetch({
      '/api/auth/me': { status: 200, body: success(ME_RESPONSE) },
      '/api/auth/permissions': { status: 200, body: success(PERMS_RESPONSE) },
      '/api/auth/logout': {
        status: 200,
        body: success({ proxyManaged: true }),
      },
    }) as unknown as typeof fetch;

    render(
      <AuthProvider _fetch={managedFetch} _onExternalRedirect={externalRedirect}>
        <Grabber />
      </AuthProvider>,
    );
    await waitFor(() => expect(authRef?.status).toBe('authenticated'));
    await act(async () => {
      await authRef!.logout();
    });
    expect(screen.getByTestId('notice').textContent).toBe('true');
  });

  it('hydrates project-scoped permissions once on mount when initialProjectId is provided', async () => {
    const permUrls: string[] = [];
    const customFetch = vi.fn((url: string) => {
      if (url.includes('/api/auth/me')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(success(ME_RESPONSE)),
        });
      }
      if (url.includes('/api/auth/permissions')) {
        permUrls.push(url);
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(success({ permissions: ['*'], policyRevision: 3 })),
        });
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    }) as unknown as typeof fetch;

    function Probe() {
      const auth = useAuth();
      return (
        <div>
          <span data-testid="status">{auth.status}</span>
          <span data-testid="active-project">{auth.activePermissionsProjectId ?? 'none'}</span>
          <span data-testid="has-wildcard">{String(auth.permissions.has('*'))}</span>
        </div>
      );
    }

    render(
      <AuthProvider initialProjectId="prj_saved" _fetch={customFetch}>
        <Probe />
      </AuthProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('authenticated'));
    expect(screen.getByTestId('active-project').textContent).toBe('prj_saved');
    expect(screen.getByTestId('has-wildcard').textContent).toBe('true');
    expect(permUrls).toEqual(['/api/auth/permissions?projectId=prj_saved']);
  });
});
