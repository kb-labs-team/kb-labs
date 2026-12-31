import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { forkMock } = vi.hoisted(() => ({ forkMock: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  fork: forkMock,
}));

const { Worker } = await import('../backends/worker-pool/worker.js');

async function workerEnvironment(settings: Record<string, string | undefined>): Promise<Record<string, string | undefined>> {
  for (const [key, value] of Object.entries({
    GATEWAY_INTERNAL_SECRET: 'test-transport-credential',
    KB_DEPLOYMENT_MODE: undefined,
    KB_MCP_AUTH_MODE: undefined,
    KB_SECURED_MODE: undefined,
    KB_TOPOLOGY: undefined,
    ...settings,
  })) {
    vi.stubEnv(key, value);
  }
  const child = Object.assign(new EventEmitter(), { send: vi.fn(), kill: vi.fn() });
  forkMock.mockReturnValue(child);
  const worker = new Worker({ workerScript: '/unused/worker.mjs' });
  const startup = worker.spawn();
  child.emit('error', new Error('test startup stopped'));
  await expect(startup).rejects.toThrow('test startup stopped');
  const options = forkMock.mock.lastCall?.[2];
  return options.env;
}

describe('worker host authentication mode', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  // case: S-489.1
  it('preserves local host mode with a transport credential stripped', async () => {
    const env = await workerEnvironment({ KB_DEPLOYMENT_MODE: 'local', KB_MCP_AUTH_MODE: 'local' });
    expect(env.KB_MCP_AUTH_MODE).toBe('local');
    expect(env.KB_SECURED_MODE).toBeUndefined();
    expect(env.GATEWAY_INTERNAL_SECRET).toBeUndefined();
  });

  // case: S-489.2
  it.each([
    {},
    { KB_DEPLOYMENT_MODE: 'secured', KB_MCP_AUTH_MODE: 'secured' },
    { KB_DEPLOYMENT_MODE: 'local' },
    { KB_MCP_AUTH_MODE: 'local' },
    { KB_DEPLOYMENT_MODE: 'local', KB_MCP_AUTH_MODE: 'secured' },
  ])('fails closed with incomplete or conflicting settings %j', async (settings) => {
    const env = await workerEnvironment(settings);
    expect(env.KB_SECURED_MODE).toBe('true');
    expect(env.GATEWAY_INTERNAL_SECRET).toBeUndefined();
  });

  // case: S-489.3
  it.each([{ KB_TOPOLOGY: 'secured' }, { KB_SECURED_MODE: 'true' }])(
    'retains explicit secured topology %j', async (settings) => {
      const env = await workerEnvironment({
        KB_DEPLOYMENT_MODE: 'local', KB_MCP_AUTH_MODE: 'local', ...settings,
      });
      expect(env.KB_SECURED_MODE).toBe('true');
      expect(env.GATEWAY_INTERNAL_SECRET).toBeUndefined();
    },
  );
});
