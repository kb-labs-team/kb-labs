import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type {
  StudioPluginEntryV2,
  StudioSurfaceDescriptor,
  StudioSurfaceEntry,
} from '@kb-labs/plugin-contracts';
import {
  usePluginScope,
  useProjectScope,
  useStudioSurface,
  type StudioSurfaceHostBridge,
} from '@kb-labs/studio-hooks';

const { loadPluginModule } = vi.hoisted(() => ({
  loadPluginModule: vi.fn(),
}));

vi.mock('./widget-loader.js', () => ({ loadPluginModule }));

import { SurfaceContainer } from './surface-container.js';

const plugin: StudioPluginEntryV2 = {
  pluginId: '@kb-labs/sample',
  pluginVersion: '2.0.0',
  remoteName: 'samplePlugin',
  remoteEntryUrl: '/plugins/@kb-labs/sample/widgets/remoteEntry.js',
  pages: [],
  menus: [],
};

const surface: StudioSurfaceEntry = {
  id: 'summary',
  entry: './SummarySurface',
  placement: 'inline',
  propsVersion: 1,
};

const descriptor: StudioSurfaceDescriptor = {
  schema: 'kb.studio-surface/1',
  instanceId: 'inst-1',
  provider: 'plugin',
  ownerId: '@kb-labs/sample',
  surfaceId: 'summary',
  propsVersion: 1,
  placement: 'inline',
  props: { title: 'Hello' },
  fallback: { title: 'Fallback', summary: 'Summary' },
};

function ContextProbe() {
  const projectId = useProjectScope();
  const pluginScope = usePluginScope();
  const surfaceCtx = useStudioSurface();
  return (
    <div data-testid="probe">
      {`${projectId ?? 'none'}|${pluginScope?.pluginId}|${pluginScope?.pluginVersion}|${surfaceCtx.descriptor.instanceId}|${typeof surfaceCtx.bridge.insertDraft}`}
    </div>
  );
}

beforeEach(() => {
  loadPluginModule.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SurfaceContainer', () => {
  it('renders loadingFallback first and then wraps the remote component in project, plugin, and surface providers', async () => {
    let resolveLoad!: (value: { default: React.ComponentType }) => void;
    loadPluginModule.mockReturnValue(
      new Promise<{ default: React.ComponentType }>((resolve) => {
        resolveLoad = resolve;
      }),
    );

    const bridge: StudioSurfaceHostBridge = { insertDraft: vi.fn() };
    render(
      <SurfaceContainer
        plugin={plugin}
        surface={surface}
        descriptor={descriptor}
        bridge={bridge}
        projectId="prj-1"
        loadingFallback={<div data-testid="loading">loading</div>}
        errorFallback={<div data-testid="error">error</div>}
      />,
    );

    expect(screen.getByTestId('loading').textContent).toBe('loading');
    expect(loadPluginModule).toHaveBeenCalledWith(
      'samplePlugin',
      './SummarySurface',
      '/plugins/@kb-labs/sample/widgets/remoteEntry.js',
    );

    await act(async () => {
      resolveLoad({ default: ContextProbe });
    });

    expect(screen.getByTestId('probe').textContent).toBe('prj-1|@kb-labs/sample|2.0.0|inst-1|function');
  });

  it('defaults bridge to an empty object when omitted', async () => {
    loadPluginModule.mockResolvedValue({ default: ContextProbe });
    render(
      <SurfaceContainer
        plugin={plugin}
        surface={surface}
        descriptor={descriptor}
        projectId={null}
        loadingFallback={<div>loading</div>}
        errorFallback={<div data-testid="error">error</div>}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('none|@kb-labs/sample|2.0.0|inst-1|undefined');
    });
  });

  it('renders errorFallback when module loading fails or lacks a default export', async () => {
    loadPluginModule.mockRejectedValueOnce(new Error('network error'));
    const first = render(
      <SurfaceContainer
        plugin={plugin}
        surface={surface}
        descriptor={descriptor}
        projectId="prj-1"
        loadingFallback={<div>loading</div>}
        errorFallback={<div data-testid="error">error</div>}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('error').textContent).toBe('error');
    });
    first.unmount();

    loadPluginModule.mockResolvedValueOnce({});
    render(
      <SurfaceContainer
        plugin={plugin}
        surface={surface}
        descriptor={descriptor}
        projectId="prj-1"
        loadingFallback={<div>loading</div>}
        errorFallback={<div data-testid="error">error</div>}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('error').textContent).toBe('error');
    });
  });

  it('isolates runtime render errors inside the surface error boundary', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ThrowingSurface: React.ComponentType = () => {
      throw new Error('boom');
    };
    loadPluginModule.mockResolvedValue({ default: ThrowingSurface });

    render(
      <SurfaceContainer
        plugin={plugin}
        surface={surface}
        descriptor={descriptor}
        projectId="prj-1"
        loadingFallback={<div>loading</div>}
        errorFallback={<div data-testid="error">isolated-error</div>}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('error').textContent).toBe('isolated-error');
    });
  });

  it('reloads when projectId changes and discards stale in-flight resolutions', async () => {
    let resolveFirst!: (value: { default: React.ComponentType }) => void;
    let resolveSecond!: (value: { default: React.ComponentType }) => void;
    loadPluginModule
      .mockReturnValueOnce(
        new Promise<{ default: React.ComponentType }>((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise<{ default: React.ComponentType }>((resolve) => {
          resolveSecond = resolve;
        }),
      );

    const First = () => <div data-testid="view">first</div>;
    const Second = () => <div data-testid="view">second</div>;

    const { rerender } = render(
      <SurfaceContainer
        plugin={plugin}
        surface={surface}
        descriptor={descriptor}
        projectId="prj-1"
        loadingFallback={<div data-testid="loading">loading</div>}
        errorFallback={<div>error</div>}
      />,
    );

    rerender(
      <SurfaceContainer
        plugin={plugin}
        surface={surface}
        descriptor={descriptor}
        projectId="prj-2"
        loadingFallback={<div data-testid="loading">loading</div>}
        errorFallback={<div>error</div>}
      />,
    );

    await act(async () => {
      resolveFirst({ default: First });
    });
    expect(screen.getByTestId('loading').textContent).toBe('loading');

    await act(async () => {
      resolveSecond({ default: Second });
    });
    expect(screen.getByTestId('view').textContent).toBe('second');
  });
});
