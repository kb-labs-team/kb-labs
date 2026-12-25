import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createProxyPlatform: vi.fn(),
  resolvePlugin: vi.fn(),
  runInProcess: vi.fn(),
  runInSubprocess: vi.fn(),
}));

vi.mock('@kb-labs/core-runtime', () => ({ createProxyPlatform: mocks.createProxyPlatform }));
vi.mock('@kb-labs/plugin-runtime', () => ({
  runInProcess: mocks.runInProcess,
  runInSubprocess: mocks.runInSubprocess,
}));
vi.mock('../handlers/local-plugin-resolver.js', () => ({
  LocalPluginResolver: class {
    resolve = mocks.resolvePlugin;
    listPlugins = vi.fn();
  },
}));

import { ExecutionHandler } from '../handlers/execution-handler.js';

describe('ExecutionHandler subprocess transport', () => {
  afterEach(() => { vi.clearAllMocks(); });

  it('passes the Gateway proxy platform into the shared stdio subprocess runner', async () => {
    const proxyPlatform = { cache: { get: vi.fn() } };
    mocks.createProxyPlatform.mockResolvedValue(proxyPlatform);
    mocks.resolvePlugin.mockResolvedValue({ pluginRoot: '/plugins/sample', handlerPath: '/plugins/sample/handler.js' });
    mocks.runInSubprocess.mockResolvedValue({ data: 'executed' });
    const handler = new ExecutionHandler({
      gatewayTransport: { send: vi.fn(), close: vi.fn() } as never,
      allowedPaths: ['/plugins'],
      executionMode: 'subprocess',
      timeoutMs: 5000,
    });

    try {
      await expect(handler.handle({
        type: 'call', requestId: 'req-stdio', adapter: 'execution', method: 'execute',
        args: [{
          executionId: 'exec-stdio', pluginId: '@test/sample', handlerRef: 'handler.js', input: {},
          descriptor: {
            hostType: 'cli', pluginId: '@test/sample', pluginVersion: '1.0.0', requestId: 'req-stdio',
            handlerId: 'sample:handler', permissions: { platform: { cache: true } },
            hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
          },
        }],
      })).resolves.toBe('executed');

      expect(mocks.runInSubprocess).toHaveBeenCalledWith(expect.objectContaining({ platform: proxyPlatform }));
    } finally {
      handler.stop();
    }
  });

  // case: S-421.1
  it('preserves #exportName and stamps executionHostType for subprocess and in-process modes', async () => {
    const proxyPlatform = { cache: { get: vi.fn() } };
    mocks.createProxyPlatform.mockResolvedValue(proxyPlatform);
    mocks.resolvePlugin.mockResolvedValue({ pluginRoot: '/plugins/sample', handlerPath: '/plugins/sample/handler.js' });
    mocks.runInSubprocess.mockResolvedValue({ data: 'sub-ok' });
    mocks.runInProcess.mockResolvedValue({ data: 'inproc-ok' });

    const subHandler = new ExecutionHandler({
      gatewayTransport: { send: vi.fn(), close: vi.fn() } as never,
      allowedPaths: ['/plugins'],
      executionMode: 'subprocess',
      timeoutMs: 5000,
    });

    try {
      await subHandler.handle({
        type: 'call', requestId: 'req-sub-exp', adapter: 'execution', method: 'execute',
        args: [{
          executionId: 'exec-sub-exp', pluginId: '@test/sample', handlerRef: 'handler.js#myExport', input: {},
          descriptor: {
            hostType: 'cli', pluginId: '@test/sample', pluginVersion: '1.0.0', requestId: 'req-sub-exp',
            handlerId: 'sample:handler', permissions: { platform: { cache: true } },
            hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
          },
        }],
      });
      expect(mocks.resolvePlugin).toHaveBeenCalledWith('@test/sample', 'handler.js', undefined);
      expect(mocks.runInSubprocess).toHaveBeenCalledWith(expect.objectContaining({
        handlerPath: '/plugins/sample/handler.js#myExport',
        descriptor: expect.objectContaining({ executionHostType: 'local' }),
      }));
    } finally {
      subHandler.stop();
    }

    const inProcHandler = new ExecutionHandler({
      gatewayTransport: { send: vi.fn(), close: vi.fn() } as never,
      allowedPaths: ['/plugins'],
      executionMode: 'in-process',
      timeoutMs: 5000,
    });
    try {
      await inProcHandler.handle({
        type: 'call', requestId: 'req-inproc-exp', adapter: 'execution', method: 'execute',
        args: [{
          executionId: 'exec-inproc-exp', pluginId: '@test/sample', handlerRef: 'handler.js', exportName: 'namedExec', input: {},
          descriptor: {
            hostType: 'cli', pluginId: '@test/sample', pluginVersion: '1.0.0', requestId: 'req-inproc-exp',
            handlerId: 'sample:handler', permissions: { platform: { cache: true } },
            hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
          },
        }],
      });
      expect(mocks.runInProcess).toHaveBeenCalledWith(expect.objectContaining({
        handlerPath: '/plugins/sample/handler.js#namedExec',
        descriptor: expect.objectContaining({ executionHostType: 'local' }),
      }));
    } finally {
      inProcHandler.stop();
    }
  });
});
