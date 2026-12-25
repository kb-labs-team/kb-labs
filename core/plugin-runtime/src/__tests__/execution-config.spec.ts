import { afterEach, describe, expect, it } from 'vitest';
import { platformContext, type PluginContextDescriptor } from '@kb-labs/plugin-contracts';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import {
  createPluginContextV3,
  setExecutionConfigResolver,
  type ExecutionConfigResolverInput,
} from '../index.js';

function makeDescriptor(overrides: Partial<PluginContextDescriptor> = {}): PluginContextDescriptor {
  return {
    hostType: 'rest',
    hostContext: { host: 'rest', method: 'GET', path: '/test', requestId: 'req-1', traceId: 'trace-1', securedMode: true },
    permissions: {},
    pluginId: '@kb-labs/commit',
    pluginVersion: '1.0.0',
    requestId: 'req-1',
    tenantId: 'tenant-1',
    projectId: 'proj-a',
    mode: 'secured',
    configSection: 'commit',
    caller: {
      authenticated: true,
      principalId: 'alice',
      principalType: 'user',
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      userId: 'alice',
      permissions: ['projects:read', 'plugins:read'],
    },
    ...overrides,
  };
}

const basePlatform = {
  logger: new NoOpLogger(),
  cache: undefined,
  storage: undefined,
  llm: undefined,
  embeddings: undefined,
  vectorStore: undefined,
  analytics: undefined,
  eventBus: undefined,
} as never;

const noopUi = {
  write: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  json: () => {},
  debug: () => {},
} as never;

afterEach(() => {
  setExecutionConfigResolver(undefined);
});

describe('execution-scoped plugin config (ADR-0065)', () => {
  // case: S-418.3
  it('isolates concurrent multi-user and multi-plugin snapshots inside platformContext ALS', async () => {
    const seen: ExecutionConfigResolverInput[] = [];
    setExecutionConfigResolver(async (input) => {
      seen.push(input);
      if (input.configSection === 'commit') {
        return { llm: { temperature: input.userId === 'alice' ? 0.2 : input.userId === 'bob' ? 0.8 : 0.5 } };
      }
      return { model: 'agents-default' };
    });

    const alice = createPluginContextV3({
      descriptor: makeDescriptor({ requestId: 'r-alice' }),
      platform: basePlatform,
      ui: noopUi,
      cwd: '/tmp/proj-a',
    }).context;
    const bob = createPluginContextV3({
      descriptor: makeDescriptor({
        requestId: 'r-bob',
        caller: {
          authenticated: true,
          principalId: 'bob',
          principalType: 'user',
          tenantId: 'tenant-1',
          projectId: 'proj-a',
          userId: 'bob',
          permissions: ['projects:read', 'plugins:read'],
        },
      }),
      platform: basePlatform,
      ui: noopUi,
      cwd: '/tmp/proj-a',
    }).context;
    const agents = createPluginContextV3({
      descriptor: makeDescriptor({
        requestId: 'r-agents',
        pluginId: '@kb-labs/agents',
        configSection: 'agents',
      }),
      platform: basePlatform,
      ui: noopUi,
      cwd: '/tmp/proj-a',
    }).context;

    const [aliceCfg, bobCfg, agentsCfg] = await Promise.all([
      platformContext.run(alice.platform, async () => {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 15);
        });
        return alice.platform.config!.getConfig();
      }),
      platformContext.run(bob.platform, async () => {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 5);
        });
        return bob.platform.config!.getConfig();
      }),
      platformContext.run(agents.platform, async () => {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 10);
        });
        return agents.platform.config!.getConfig();
      }),
    ]);

    expect(aliceCfg).toEqual({ llm: { temperature: 0.2 } });
    expect(bobCfg).toEqual({ llm: { temperature: 0.8 } });
    expect(agentsCfg).toEqual({ model: 'agents-default' });
    expect(Object.isFrozen(aliceCfg)).toBe(true);
    expect(seen).toHaveLength(3);
  });

  // case: S-418.2
  it('omits userId for cron/webhook/automation executions so personal preferences never apply', async () => {
    let observedUserId: string | undefined = 'sentinel';
    setExecutionConfigResolver(async (input) => {
      observedUserId = input.userId;
      return { llm: { temperature: input.userId ? 0.1 : 0.5 } };
    });

    const cronCtx = createPluginContextV3({
      descriptor: makeDescriptor({
        hostType: 'cron',
        hostContext: { host: 'cron', cronId: 'daily', schedule: '0 0 * * *', scheduledAt: '2026-12-25T00:00:00.000Z' },
        caller: {
          authenticated: true,
          principalId: 'cron-1',
          principalType: 'automation',
          tenantId: 'tenant-1',
          projectId: 'proj-a',
          userId: 'alice',
          permissions: ['plugins:read'],
        },
      }),
      platform: basePlatform,
      ui: noopUi,
      cwd: '/tmp/proj-a',
    }).context;

    const cfg = await cronCtx.platform.config!.getConfig();
    expect(observedUserId).toBeUndefined();
    expect(cfg).toEqual({ llm: { temperature: 0.5 } });
  });

  // case: S-417.4
  it('keeps in-flight snapshot immutable while next execution observes updated config', async () => {
    let temperature = 0.3;
    setExecutionConfigResolver(async () => ({ llm: { temperature } }));

    const first = createPluginContextV3({
      descriptor: makeDescriptor({ requestId: 'r-1' }),
      platform: basePlatform,
      ui: noopUi,
      cwd: '/tmp/proj-a',
    }).context;

    expect(await first.platform.config!.getConfig()).toEqual({ llm: { temperature: 0.3 } });
    temperature = 0.9;
    // In-flight execution retains its original immutable snapshot
    expect(await first.platform.config!.getConfig()).toEqual({ llm: { temperature: 0.3 } });

    // Next execution on the warm process sees the updated value
    const second = createPluginContextV3({
      descriptor: makeDescriptor({ requestId: 'r-2' }),
      platform: basePlatform,
      ui: noopUi,
      cwd: '/tmp/proj-a',
    }).context;
    expect(await second.platform.config!.getConfig()).toEqual({ llm: { temperature: 0.9 } });
  });

  // case: S-418.3
  it('denies foreign configSection, platform section, and getRawConfig()', async () => {
    setExecutionConfigResolver(async () => ({ enabled: true }));
    const ctx = createPluginContextV3({
      descriptor: makeDescriptor(),
      platform: basePlatform,
      ui: noopUi,
      cwd: '/tmp/proj-a',
    }).context;

    await expect(ctx.platform.config!.getConfig('platform')).rejects.toThrow(/not permitted/i);
    await expect(ctx.platform.config!.getConfig('agents')).rejects.toThrow(/not permitted/i);
    await expect(ctx.platform.config!.getRawConfig()).rejects.toThrow(/not permitted/i);
  });
});
