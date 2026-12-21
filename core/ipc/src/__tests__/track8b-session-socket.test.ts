import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IPlatformAdapters } from '@kb-labs/core-platform';
import { IPC_PROTOCOL_VERSION, deserialize, serialize } from '@kb-labs/core-platform/serializable';
import { UnixSocketServer } from '../ipc/unix-socket-server.js';
import { UnixSocketTransport } from '../transport/unix-socket-transport.js';

function createBasePlatform(cacheGet: (key: string) => Promise<unknown>): IPlatformAdapters {
  return {
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      trace: vi.fn(),
      child: vi.fn(),
    } as unknown as IPlatformAdapters['logger'],
    analytics: {} as IPlatformAdapters['analytics'],
    vectorStore: {} as IPlatformAdapters['vectorStore'],
    llm: {} as IPlatformAdapters['llm'],
    embeddings: {} as IPlatformAdapters['embeddings'],
    cache: {
      get: vi.fn(cacheGet) as IPlatformAdapters['cache']['get'],
      set: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
      zadd: vi.fn(async () => {}),
      zrangebyscore: vi.fn(async () => []),
      zrem: vi.fn(async () => {}),
      setIfNotExists: vi.fn(async () => true),
    },
    config: {} as IPlatformAdapters['config'],
    storage: {} as IPlatformAdapters['storage'],
    eventBus: {
      subscribe: vi.fn(() => () => {}),
      publish: vi.fn(async () => {}),
    },
    invoke: {} as IPlatformAdapters['invoke'],
    documentDatabase: {} as IPlatformAdapters['documentDatabase'],
    kvStore: {} as IPlatformAdapters['kvStore'],
    logs: {} as IPlatformAdapters['logs'],
    processExecutor: {
      execute: vi.fn(async () => ({})),
    } as unknown as IPlatformAdapters['processExecutor'],
  };
}

describe('Track 8B UnixSocketServer execution sessions', () => {
  let socketPath: string;
  let server: UnixSocketServer | undefined;

  beforeEach(() => {
    socketPath = join(tmpdir(), `kb-8b-ipc-${process.pid}-${Math.random().toString(16).slice(2)}.sock`);
  });

  afterEach(async () => {
    if (server?.isStarted()) {
      await server.close();
    }
    if (fs.existsSync(socketPath)) {
      fs.unlinkSync(socketPath);
    }
  });

  it('fails closed without a valid session token, dispatches to session.platform, enforces allowlist, and revokes on unregister', async () => {
    const rawPlatform = createBasePlatform(async () => 'RAW_LEAK');
    const sessionPlatform = createBasePlatform(async (k) => `session:${k}`);
    server = new UnixSocketServer(rawPlatform, {
      socketPath,
      requireAuth: true,
      requireExecutionSession: true,
    });
    await server.start();

    const transport = new UnixSocketTransport({ socketPath, autoReconnect: false });
    try {
      // Missing token must be rejected
      const missingRes = await transport.send({
        type: 'adapter:call',
        requestId: 'r-missing',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'cache',
        method: 'get',
        args: [serialize('k')],
      });
      expect(missingRes.error?.message).toMatch(/Unauthorized/);
      expect(rawPlatform.cache.get).not.toHaveBeenCalled();

      // Server authToken alone must NOT grant access in session mode
      transport.setAuthToken(server.getAuthToken());
      const serverTokenRes = await transport.send({
        type: 'adapter:call',
        requestId: 'r-server-tok',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'cache',
        method: 'get',
        args: [serialize('k')],
      });
      expect(serverTokenRes.error?.message).toMatch(/Unauthorized/);

      // Register a session allowing only cache
      const sessionToken = 'tok-session-1';
      server.registerExecutionSession(sessionToken, {
        platform: sessionPlatform,
        allowedAdapters: ['logger', 'cache'],
      });
      transport.setAuthToken(sessionToken);

      const okRes = await transport.send({
        type: 'adapter:call',
        requestId: 'r-ok',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'cache',
        method: 'get',
        args: [serialize('foo')],
      });
      expect(okRes.error).toBeUndefined();
      expect(deserialize(okRes.result!)).toBe('session:foo');
      expect(rawPlatform.cache.get).not.toHaveBeenCalled();

      // Spoofing client permissions.adapters must NOT bypass session allowlist
      const deniedRes = await transport.send({
        type: 'adapter:call',
        requestId: 'r-denied-storage',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'storage',
        method: 'read',
        args: [serialize('/secret')],
        context: { permissions: { adapters: ['storage'] } },
      });
      expect(deniedRes.error?.message).toContain('not allowed by execution session');

      // processExecutor is unconditionally rejected
      const deniedProc = await transport.send({
        type: 'adapter:call',
        requestId: 'r-denied-proc',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'processExecutor',
        method: 'execute',
        args: [],
      });
      expect(deniedProc.error?.message).toContain("Adapter 'processExecutor' is not exposed over IPC");

      // Unregister revokes token immediately
      server.unregisterExecutionSession(sessionToken);
      const revokedRes = await transport.send({
        type: 'adapter:call',
        requestId: 'r-revoked',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'cache',
        method: 'get',
        args: [serialize('foo')],
      });
      expect(revokedRes.error?.message).toMatch(/Unauthorized/);

      // Clearing authToken works
      transport.setAuthToken(undefined);
    } finally {
      await transport.close();
    }
  });
});
