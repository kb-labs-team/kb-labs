/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import * as React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AuthContext, type AuthState } from '../../auth/auth-provider.js';
import type { AuthHttpClient } from '../../auth/http-client.js';
import { _setAuthClientForTesting } from '../../auth/shared-client.js';
import { ProjectContextProvider } from '../../providers/project-context-provider.js';
import {
  ProjectAccessPage,
  type ProjectAccessData,
  type ProjectAccessMember,
} from '../project-access-page.js';

beforeEach(() => {
  window.localStorage.clear();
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
  window.localStorage.clear();
});

function makeAuth(permissions: string[] = ['*']): AuthState {
  return {
    status: 'authenticated',
    user: { userId: 'u-owner', email: 'owner@acme.test', tenantId: 'acme' },
    permissions: new Set(permissions),
    refreshPermissions: vi.fn().mockResolvedValue(undefined),
    login: vi.fn(),
    logout: vi.fn(),
  };
}

describe('ProjectAccessPage (/projects/:projectId/access)', () => {
  // case: S-401.5
  // case: S-401.7
  it('manages project visibility, additive explicit member grants, Exclude from project (blockIdpSync: true), and Restore inheritance', async () => {
    let serverState: ProjectAccessData = {
      projectId: 'project-open-a',
      visibility: 'organization',
      defaultProjectRoleId: 'developer',
      roles: [
        {
          roleId: 'role-admin',
          slug: 'project-admin',
          title: 'Project Admin',
          scope: 'project',
          permissions: [],
        },
        {
          roleId: 'role-dev',
          slug: 'developer',
          title: 'Developer',
          scope: 'project',
          permissions: [],
        },
        {
          roleId: 'role-rel',
          slug: 'release-duty',
          title: 'Release Duty',
          scope: 'project',
          permissions: [],
        },
      ],
      members: [
        {
          userId: 'dev-alice',
          email: 'alice@corp.test',
          mode: 'inherit',
          blockIdpSync: false,
          roleIds: [],
          idpRoleIds: ['project-admin'],
        },
      ],
    };

    const putPayloads: Array<Record<string, unknown>> = [];
    const clientFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/v1/projects/project-open-a/access' && (!init?.method || init.method === 'GET')) {
        return serverState;
      }
      if (path === '/v1/projects/project-open-a/access' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        putPayloads.push(body);
        if (body.visibility === 'organization' || body.visibility === 'private') {
          serverState = { ...serverState, visibility: body.visibility };
        }
        if (Array.isArray(body.members)) {
          serverState = {
            ...serverState,
            members: (body.members as ProjectAccessMember[]).map((m) => {
              const prev = serverState.members.find((p) => p.userId === m.userId);
              return { ...prev, ...m };
            }),
          };
        }
        return serverState;
      }
      return { roles: serverState.roles };
    });
    _setAuthClientForTesting({ fetch: clientFetch } as unknown as AuthHttpClient);

    render(
      <MemoryRouter initialEntries={['/projects/project-open-a/access']}>
        <AuthContext.Provider value={makeAuth(['*'])}>
          <ProjectContextProvider>
            <Routes>
              <Route path="/projects/:projectId/access" element={<ProjectAccessPage />} />
            </Routes>
          </ProjectContextProvider>
        </AuthContext.Provider>
      </MemoryRouter>,
    );

    await screen.findByText('alice@corp.test');
    expect(screen.getByText('Inherited')).toBeDefined();
    expect(screen.getByText('IdP: project-admin')).toBeDefined();

    // 1. Exclude dev-alice from project-open-a -> mode: 'explicit', roleIds: [], blockIdpSync: true (S-401.7)
    const aliceRow = screen.getByText('alice@corp.test').closest('tr')!;
    await act(async () => {
      fireEvent.click(within(aliceRow).getByRole('button', { name: 'Exclude from project' }));
    });

    await waitFor(() => expect(screen.getByText('Excluded')).toBeDefined());
    expect(putPayloads.at(-1)).toMatchObject({
      userId: 'dev-alice',
      mode: 'explicit',
      roleIds: [],
      blockIdpSync: true,
    });
    expect(screen.getByText('IdP: project-admin (blocked)')).toBeDefined();

    // 2. Restore inheritance -> mode: 'inherit', roleIds: [], blockIdpSync: false (S-401.7)
    const aliceRowAfterExclude = screen.getByText('alice@corp.test').closest('tr')!;
    await act(async () => {
      fireEvent.click(
        within(aliceRowAfterExclude).getByRole('button', { name: 'Restore inheritance' }),
      );
    });

    await waitFor(() => expect(screen.getByText('Inherited')).toBeDefined());
    expect(putPayloads.at(-1)).toMatchObject({
      userId: 'dev-alice',
      mode: 'inherit',
      roleIds: [],
      blockIdpSync: false,
    });

    // 3. Switch visibility to Private and grant explicit access to contractor-bob (S-401.5)
    await act(async () => {
      fireEvent.click(screen.getByText('Private'));
    });
    expect(putPayloads.at(-1)).toMatchObject({ visibility: 'private' });

    fireEvent.change(screen.getByLabelText('Member user ID or email'), {
      target: { value: 'contractor-bob' },
    });
    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: 'add project member form' }));
    });

    await waitFor(() => expect(screen.getByText('contractor-bob')).toBeDefined());
    expect(putPayloads.at(-1)).toMatchObject({
      userId: 'contractor-bob',
      mode: 'explicit',
      roleIds: ['developer'],
      blockIdpSync: false,
    });
  });
});
