/** @vitest-environment jsdom */
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type {
  StudioPluginEntryV2,
  StudioSurfaceDescriptor,
  StudioSurfaceEntry,
} from '@kb-labs/plugin-contracts';
import { UISurfaceSlot, type StudioSurfaceHostBridge } from '@kb-labs/studio-hooks';

const surfaceContainerMock = vi.fn(
  ({
    descriptor,
    projectId,
    bridge,
  }: {
    descriptor: StudioSurfaceDescriptor;
    projectId: string | null;
    bridge?: StudioSurfaceHostBridge;
  }) => (
    <div
      data-testid="surface-container"
      data-placement={descriptor.placement}
      data-project-id={projectId ?? 'none'}
      data-has-bridge={String(Boolean(bridge))}
    />
  ),
);

vi.mock('@kb-labs/studio-federation', () => ({
  SurfaceContainer: (props: Parameters<typeof surfaceContainerMock>[0]) => surfaceContainerMock(props),
}));

import { AuthContext, type AuthState } from '../../auth/auth-provider';
import { SettingsProvider } from '../settings-provider';
import { StudioAppLocaleProvider } from '../locale-provider';
import { ProjectContextProvider } from '../project-context-provider';
import { RegistryV2Context } from '../registry-v2-provider';
import { StudioSurfaceHostProvider } from '../surface-host-provider';

const baseSurface: StudioSurfaceEntry = {
  id: 'summary',
  entry: './SummarySurface',
  placement: 'both',
  propsVersion: 2,
  requiredPermissions: ['read-summary'],
};

const basePlugin: StudioPluginEntryV2 = {
  pluginId: '@kb-labs/sample',
  remoteName: 'samplePlugin',
  remoteEntryUrl: '/plugins/@kb-labs/sample/widgets/remoteEntry.js',
  pages: [],
  menus: [],
  surfaces: [baseSurface],
};

const baseDescriptor: StudioSurfaceDescriptor = {
  schema: 'kb.studio-surface/1',
  instanceId: 'inst-1',
  provider: 'plugin',
  ownerId: '@kb-labs/sample',
  surfaceId: 'summary',
  propsVersion: 2,
  placement: 'inline',
  props: { secretPayload: 'SECRET_PROP_VALUE' },
  fallback: {
    title: 'Fallback Title',
    summary: 'SECRET_FALLBACK_SUMMARY',
  },
};

function renderSlot(options: {
  descriptor?: StudioSurfaceDescriptor;
  placement?: 'inline' | 'inspector';
  bridge?: StudioSurfaceHostBridge;
  plugins?: StudioPluginEntryV2[];
  registryLoading?: boolean;
  permissionsLoading?: boolean;
  permissions?: string[];
  enforcePluginAccess?: boolean;
  projectId?: string;
} = {}) {
  localStorage.clear();
  if (options.projectId) {
    localStorage.setItem('kb-studio-active-project', options.projectId);
  }

  const authState: AuthState = {
    status: 'authenticated',
    user: { userId: 'u1', email: 'u1@example.com', tenantId: 't1' },
    permissions: new Set(
      options.permissions ?? ['plugin:@kb-labs/sample:access', 'plugin:@kb-labs/sample:read-summary'],
    ),
    login: async () => undefined,
    logout: async () => undefined,
    isProjectPermissionsLoading: options.permissionsLoading ?? false,
    enforcePluginAccess: options.enforcePluginAccess ?? true,
  };

  return render(
    <SettingsProvider>
      <StudioAppLocaleProvider>
        <AuthContext.Provider value={authState}>
          <ProjectContextProvider>
            <RegistryV2Context.Provider
              value={{
                registry: {
                  schema: 'kb.studio/2',
                  schemaVersion: 2,
                  generatedAt: new Date().toISOString(),
                  plugins: options.plugins ?? [basePlugin],
                },
                registryUrl: '/api/v1/studio/registry',
                refreshRegistry: async () => undefined,
                loading: options.registryLoading ?? false,
                error: null,
              }}
            >
              <StudioSurfaceHostProvider>
                <UISurfaceSlot
                  descriptor={options.descriptor ?? baseDescriptor}
                  placement={options.placement}
                  bridge={options.bridge}
                />
              </StudioSurfaceHostProvider>
            </RegistryV2Context.Provider>
          </ProjectContextProvider>
        </AuthContext.Provider>
      </StudioAppLocaleProvider>
    </SettingsProvider>,
  );
}

afterEach(() => {
  cleanup();
  surfaceContainerMock.mockClear();
  localStorage.clear();
});

describe('StudioSurfaceHostProvider', () => {
  it('renders a loading skeleton while registry or project permissions are loading', () => {
    const first = renderSlot({ registryLoading: true });
    expect(first.container.querySelector('[data-kb-surface-fallback="true"]')).toBeNull();
    expect(screen.queryByTestId('surface-container')).toBeNull();
    first.unmount();

    const second = renderSlot({ permissionsLoading: true });
    expect(second.container.querySelector('[data-kb-surface-fallback="true"]')).toBeNull();
    expect(screen.queryByTestId('surface-container')).toBeNull();
  });

  it('renders a data-free fallback for invalid schema, missing surface, denied access, version mismatch, or placement mismatch', () => {
    const cases: Array<{ label: string; options: Parameters<typeof renderSlot>[0]; expectedText: string }> = [
      {
        label: 'invalid provider',
        options: { descriptor: { ...baseDescriptor, provider: 'host' } },
        expectedText: 'Surface unavailable',
      },
      {
        label: 'missing plugin',
        options: { plugins: [] },
        expectedText: 'Surface unavailable',
      },
      {
        label: 'access denied',
        options: { permissions: ['plugin:@kb-labs/sample:access'] },
        expectedText: 'Access required to view this surface',
      },
      {
        label: 'version mismatch',
        options: { descriptor: { ...baseDescriptor, propsVersion: 1 } },
        expectedText: 'Incompatible surface version',
      },
      {
        label: 'placement mismatch',
        options: {
          plugins: [{ ...basePlugin, surfaces: [{ ...baseSurface, placement: 'inline' }] }],
          placement: 'inspector',
        },
        expectedText: 'Surface unavailable',
      },
    ];

    for (const testCase of cases) {
      const view = renderSlot(testCase.options);
      const fallback = view.container.querySelector('[data-kb-surface-fallback="true"]');
      expect(fallback, testCase.label).not.toBeNull();
      expect(fallback?.textContent, testCase.label).toContain(testCase.expectedText);
      expect(view.container.textContent, testCase.label).not.toContain('SECRET_PROP_VALUE');
      expect(view.container.textContent, testCase.label).not.toContain('SECRET_FALLBACK_SUMMARY');
      expect(screen.queryByTestId('surface-container'), testCase.label).toBeNull();
      view.unmount();
    }
  });

  it('mounts SurfaceContainer with effective placement, projectId, and bridge when allowed', () => {
    const bridge: StudioSurfaceHostBridge = { insertDraft: vi.fn() };
    renderSlot({
      placement: 'inspector',
      bridge,
      projectId: 'prj-42',
    });

    const node = screen.getByTestId('surface-container');
    expect(node.getAttribute('data-placement')).toBe('inspector');
    expect(node.getAttribute('data-project-id')).toBe('prj-42');
    expect(node.getAttribute('data-has-bridge')).toBe('true');
    expect(surfaceContainerMock).toHaveBeenCalledTimes(1);
  });
});
