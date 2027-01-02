import { describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ProjectScopeProvider } from '../project-scope-context.js';
import { resolveProjectWsUrl, useWebSocket } from '../use-websocket.js';

function projectWrapper(projectId: string | null) {
  return ({ children }: { children: ReactNode }) => (
    <ProjectScopeProvider projectId={projectId}>{children}</ProjectScopeProvider>
  );
}

describe('Studio plugin WebSocket project scope', () => {
  it('routes a plugin WebSocket through the selected project without changing plugin code', async () => {
    const socket = vi.fn(class {
      close = vi.fn();
      set onopen(_handler: unknown) {}
      set onmessage(_handler: unknown) {}
      set onclose(_handler: unknown) {}
      set onerror(_handler: unknown) {}
    });
    vi.stubGlobal('WebSocket', socket);
    const configOwner = window as unknown as Record<string, unknown>;
    const previousConfig = configOwner['__KB_STUDIO_CONFIG__'];
    configOwner['__KB_STUDIO_CONFIG__'] = { KB_API_BASE_URL: '/api/v1' };
    try {
      const { result } = renderHook(
        () => useWebSocket('/api/v1/ws/plugins/agents/session/session-a'),
        { wrapper: projectWrapper('project-a') },
      );

      await waitFor(() => expect(socket).toHaveBeenCalledTimes(1));
      expect(socket).toHaveBeenCalledWith(
        `ws://${window.location.host}/api/v1/projects/project-a/rest/ws/plugins/agents/session/session-a`,
      );
      expect(result.current.status).toBe('connecting');
    } finally {
      configOwner['__KB_STUDIO_CONFIG__'] = previousConfig;
      vi.unstubAllGlobals();
    }
  });

  it('rewrites an explicit other-project path to the ambient selection and preserves recovery query', () => {
    const scoped = resolveProjectWsUrl(
      'ws://localhost:3000/api/v1/projects/project-b/rest/ws/plugins/agents/session/session-a?afterSeq=9',
      'project-a',
    );
    expect(scoped).toBe('ws://localhost:3000/api/v1/projects/project-a/rest/ws/plugins/agents/session/session-a?afterSeq=9');
  });

  it('rejects a project plugin socket URL on a different origin', async () => {
    const socket = vi.fn();
    vi.stubGlobal('WebSocket', socket);
    try {
      const { result } = renderHook(
        () => useWebSocket('wss://untrusted.example/api/v1/ws/plugins/agents/session/session-a'),
        { wrapper: projectWrapper('project-a') },
      );
      await waitFor(() => expect(result.current.status).toBe('error'));
      expect(socket).not.toHaveBeenCalled();
      expect(result.current.error).toMatchObject({ message: 'Could not route the plugin WebSocket through the selected project.' });
      result.current.connect();
      expect(socket).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps existing WebSocket behavior when no project is selected', async () => {
    const socket = vi.fn(class {
      close = vi.fn();
      set onopen(_handler: unknown) {}
      set onmessage(_handler: unknown) {}
      set onclose(_handler: unknown) {}
      set onerror(_handler: unknown) {}
    });
    vi.stubGlobal('WebSocket', socket);
    try {
      renderHook(() => useWebSocket('/api/v1/ws/plugins/agents/session/session-a'), {
        wrapper: projectWrapper(null),
      });
      await waitFor(() => expect(socket).toHaveBeenCalledTimes(1));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('defers close() until onopen when disconnecting or unmounting a CONNECTING socket', async () => {
    let instance: {
      readyState: number;
      close: ReturnType<typeof vi.fn>;
      onopen: ((event: Event) => void) | null;
      onmessage: unknown;
      onclose: unknown;
      onerror: unknown;
    } | null = null;

    class ConnectingWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      readyState = 0;
      close = vi.fn();
      onopen: ((event: Event) => void) | null = null;
      onmessage: unknown = null;
      onclose: unknown = null;
      onerror: unknown = null;
      constructor() {
        instance = this;
      }
    }

    vi.stubGlobal('WebSocket', ConnectingWebSocket);
    try {
      const { result, unmount } = renderHook(
        () => useWebSocket('/api/v1/ws/plugins/agents/session/session-connecting'),
        { wrapper: projectWrapper(null) },
      );

      await waitFor(() => expect(instance).not.toBeNull());
      result.current.disconnect(1000, 'user-left');
      expect(instance!.close).not.toHaveBeenCalled();

      instance!.readyState = 1;
      instance!.onopen?.(new Event('open'));
      expect(instance!.close).toHaveBeenCalledWith(1000, 'user-left');

      unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
