/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import * as React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { AuthContext, type AuthState } from '../../auth/auth-provider.js';
import type { AuthHttpClient } from '../../auth/http-client.js';
import { _setAuthClientForTesting } from '../../auth/shared-client.js';
import { AdminRolesPage, type RoleRecord } from '../admin-roles-page.js';

beforeEach(() => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
});

afterEach(() => {
  _setAuthClientForTesting(null);
  vi.unstubAllGlobals();
});

const INITIAL_ROLES: RoleRecord[] = [
  {
    roleId: 'role-owner',
    slug: 'system:owner',
    title: 'System Owner',
    scope: 'organization',
    permissions: ['*'],
    builtIn: true,
    immutablePermissions: true,
    revision: 1,
  },
  {
    roleId: 'role-dev',
    slug: 'developer',
    title: 'Developer',
    scope: 'project',
    permissions: [
      'projects:read',
      'workflows:read',
      'plugin:@kb-labs/demo-plain:access',
      'plugin:@acme/release-pro:access',
    ],
    builtIn: true,
    immutablePermissions: false,
    revision: 2,
  },
];

const CATALOG_FIXTURE = {
  platformPermissions: [
    { id: 'projects:read', title: 'Read projects' },
    { id: 'workflows:read', title: 'Read workflows' },
    { id: 'workflows:write', title: 'Run & edit workflows' },
  ],
  plugins: [
    {
      pluginId: '@kb-labs/demo-plain',
      title: 'Demo Plain',
      accessPermissionId: 'plugin:@kb-labs/demo-plain:access',
      capabilities: [],
    },
    {
      pluginId: '@acme/release-pro',
      title: 'Acme Release Pro',
      accessPermissionId: 'plugin:@acme/release-pro:access',
      capabilities: [
        {
          id: 'approve-prod',
          permissionId: 'plugin:@acme/release-pro:approve-prod',
          title: 'Approve Production Releases',
        },
        {
          id: 'force-push',
          permissionId: 'plugin:@acme/release-pro:force-push',
          title: 'Force Push Tags',
        },
      ],
    },
    {
      pluginId: '@acme/audit-helper',
      title: 'Acme Audit Helper',
      accessPermissionId: 'plugin:@acme/audit-helper:access',
      capabilities: [
        {
          id: 'approve-prod',
          permissionId: 'plugin:@acme/audit-helper:approve-prod',
          title: 'Audit Approve Prod',
        },
      ],
    },
  ],
};

function makeAuth(permissions: string[]): AuthState {
  return {
    status: 'authenticated',
    user: { userId: 'u-admin', email: 'admin@acme.test', tenantId: 'acme' },
    permissions: new Set(permissions),
    login: vi.fn(),
    logout: vi.fn(),
  };
}

describe('AdminRolesPage (/admin/roles)', () => {
  // case: S-400.1
  // case: S-402.1
  // case: S-403.1
  it('displays synthesized Enabled/Hidden plugin toggles, isolated nested plugin capabilities, and locks immutable system:owner', async () => {
    const clientFetch = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path === '/auth/roles') return { roles: INITIAL_ROLES };
      if (path === '/v1/admin/rbac/catalog') return CATALOG_FIXTURE;
      return {};
    });
    _setAuthClientForTesting({ fetch: clientFetch } as unknown as AuthHttpClient);

    render(
      <MemoryRouter>
        <AuthContext.Provider value={makeAuth(['*'])}>
          <AdminRolesPage />
        </AuthContext.Provider>
      </MemoryRouter>,
    );

    // Initially selects System Owner -> Save changes & plugin toggles are disabled (immutable)
    await screen.findByText('Demo Plain');
    const saveBtn = screen.getByRole('button', { name: 'Save changes' });
    expect(saveBtn.hasAttribute('disabled')).toBe(true);
    expect(
      screen.getByRole('switch', { name: 'Plugin access for @kb-labs/demo-plain' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);

    // Switch to editable Developer role
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Developer/i }));
    });

    // @kb-labs/demo-plain shows Enabled despite having zero custom capabilities (S-402.1)
    const demoBlock = screen.getByTestId('plugin-rbac-@kb-labs/demo-plain');
    expect(within(demoBlock).getByText('Enabled')).toBeDefined();

    // @acme/release-pro and @acme/audit-helper have isolated `approve-prod` checkboxes (S-403.1)
    const releaseBlock = screen.getByTestId('plugin-rbac-@acme/release-pro');
    const auditBlock = screen.getByTestId('plugin-rbac-@acme/audit-helper');

    const releaseApprove = within(releaseBlock).getByRole('checkbox', {
      name: /Approve Production Releases/i,
    }) as HTMLInputElement;
    const auditApprove = within(auditBlock).getByRole('checkbox', {
      name: /Audit Approve Prod/i,
    }) as HTMLInputElement;

    expect(releaseApprove.checked).toBe(false);
    expect(auditApprove.checked).toBe(false);

    await act(async () => {
      fireEvent.click(releaseApprove);
    });
    expect(releaseApprove.checked).toBe(true);
    expect(auditApprove.checked).toBe(false);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    });

    const putCall = clientFetch.mock.calls.find(
      ([path, init]) =>
        path === '/auth/roles/role-dev' && (init as RequestInit | undefined)?.method === 'PUT',
    );
    expect(putCall).toBeDefined();
    const putBody = JSON.parse(String((putCall?.[1] as RequestInit).body)) as {
      permissions: string[];
    };
    expect(putBody.permissions).toContain('plugin:@acme/release-pro:approve-prod');
    expect(putBody.permissions).not.toContain('plugin:@acme/audit-helper:approve-prod');
  });

  // case: S-401.1
  // case: S-400.10
  it('creates custom project roles and disables permissions outside the caller Privilege Ceiling', async () => {
    const rolesState = [...INITIAL_ROLES];
    const clientFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/auth/roles' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as {
          slug: string;
          title: string;
          scope: 'organization' | 'project';
          permissions: string[];
        };
        const created: RoleRecord = {
          roleId: `role-${body.slug}`,
          slug: body.slug,
          title: body.title,
          scope: body.scope,
          permissions: body.permissions,
          builtIn: false,
          immutablePermissions: false,
          revision: 1,
        };
        rolesState.push(created);
        return { role: created };
      }
      if (path === '/auth/roles') return { roles: rolesState };
      if (path === '/v1/admin/rbac/catalog') return CATALOG_FIXTURE;
      return {};
    });
    _setAuthClientForTesting({ fetch: clientFetch } as unknown as AuthHttpClient);

    // Delegated role manager holds iam:roles:manage + projects:read + workflows:read,
    // but LACKS workflows:write and plugin:@acme/release-pro:force-push!
    const delegatedAuth = makeAuth([
      'iam:roles:manage',
      'projects:read',
      'workflows:read',
      'plugin:@acme/release-pro:access',
    ]);

    render(
      <MemoryRouter>
        <AuthContext.Provider value={delegatedAuth}>
          <AdminRolesPage />
        </AuthContext.Provider>
      </MemoryRouter>,
    );

    await screen.findByText('Demo Plain');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /New role/i }));
    });

    fireEvent.change(screen.getByLabelText('Role title'), { target: { value: 'QA Observer' } });
    expect((screen.getByLabelText('Role slug') as HTMLInputElement).value).toBe('qa-observer');

    const readProjectsCb = screen.getByRole('checkbox', { name: /Read projects/i }) as HTMLInputElement;
    const readWorkflowsCb = screen.getByRole('checkbox', { name: /Read workflows/i }) as HTMLInputElement;
    const writeWorkflowsCb = screen.getByRole('checkbox', { name: /Run & edit workflows/i }) as HTMLInputElement;
    const forcePushCb = screen.getByRole('checkbox', { name: /Force Push Tags/i }) as HTMLInputElement;

    // Out-of-ceiling permissions must be disabled!
    expect(writeWorkflowsCb.disabled).toBe(true);
    expect(forcePushCb.disabled).toBe(true);

    await act(async () => {
      fireEvent.click(readProjectsCb);
      fireEvent.click(readWorkflowsCb);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create role' }));
    });

    const postCall = clientFetch.mock.calls.find(
      ([path, init]) => path === '/auth/roles' && (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(postCall).toBeDefined();
    expect(JSON.parse(String((postCall?.[1] as RequestInit).body))).toEqual({
      slug: 'qa-observer',
      title: 'QA Observer',
      scope: 'project',
      permissions: ['projects:read', 'workflows:read'],
    });
  });
});
