import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi, afterEach } from 'vitest';
import type {
  BillingContext,
  ILLM,
  ILLMRouter,
  IPlatformAdapters,
  LLMResponse,
} from '@kb-labs/core-platform';
import {
  ErrorEnvelopeError,
  QuotaGovernanceEngine,
  isQuotaExceededError,
} from '@kb-labs/core-platform';
import {
  InMemoryDocumentDatabase,
  InMemoryKVStore,
} from '@kb-labs/core-platform/inmemory';
import { PermissionError } from '@kb-labs/plugin-contracts';
import {
  normalizeExecutionScope,
} from '../execution-scope.js';
import {
  deriveChildBillingContext,
  resolveBillingContext,
} from '../billing-context.js';
import {
  DEFAULT_CACHE_MAX_VALUE_BYTES,
  DEFAULT_EVENT_BUS_MAX_PAYLOAD_BYTES,
  createHostQuotasClient,
  createQuotaExecutionHandle,
  wrapLlmWithQuota,
} from '../quota-binding.js';
import {
  wrapCache,
  wrapEventBus,
  wrapNotifier,
} from '../adapter-registry.js';
import { createFSShim } from '../../runtime/fs-shim.js';
import {
  createInvokeAPI,
  readBillingContextFromInvokeOptions,
} from '../../api/invoke.js';
import { createPluginContextV3 } from '../../context/context-factory.js';
import { createMockPlatform, createMockUI } from '../../__tests__/test-mocks.js';

function createEngine() {
  const docs = new InMemoryDocumentDatabase();
  const kv = new InMemoryKVStore();
  const engine = new QuotaGovernanceEngine({ docs, kv, now: () => 1_700_000_000_000 });
  return { engine, docs, kv };
}

function makeBilling(overrides: Partial<BillingContext> = {}): BillingContext {
  return resolveBillingContext({
    installationId: 'inst-1',
    mode: 'secured',
    tenantId: 'ten-1',
    projectId: 'prj-1',
    userId: 'usr-1',
    executingPluginId: 'plugin-a',
    executionId: 'exec-1',
    operationId: 'op-root',
    ...overrides,
  });
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-quota-fs-'));
  tempDirs.push(dir);
  return dir;
}

describe('Wave 2B quota binding and BillingContext propagation', () => {
  it('keeps ExecutionScope namespace-only and derives child BillingContext with fresh operationId and settlementOwner=false', () => {
    const scope = normalizeExecutionScope({
      mode: 'secured',
      tenantId: 'ten-1',
      projectId: 'prj-1',
      userId: 'usr-1',
      actorType: 'plugin',
      principalId: 'plugin-a',
    });
    expect(Object.keys(scope).sort()).toEqual([
      'actorType',
      'mode',
      'principalId',
      'projectId',
      'tenantId',
      'userId',
    ]);

    expect(() =>
      resolveBillingContext({ mode: 'secured', executingPluginId: 'plugin-a' }),
    ).toThrow(PermissionError);

    const parent = makeBilling({ settlementOwner: true });
    const child = deriveChildBillingContext(parent, { executingPluginId: 'plugin-b' });

    expect(child.tenantId).toBe(parent.tenantId);
    expect(child.projectId).toBe(parent.projectId);
    expect(child.subjectId).toBe(parent.subjectId);
    expect(child.executionId).toBe(parent.executionId);
    expect(child.executingPluginId).toBe('plugin-b');
    expect(child.operationId).not.toBe(parent.operationId);
    expect(child.settlementOwner).toBe(false);
  });

  it('wrapLlmWithQuota fails closed on empty models: [], disallowed model, and "default" placeholder with 0 upstream calls', async () => {
    const { engine } = createEngine();
    const billing = makeBilling();
    const complete = vi.fn(async (): Promise<LLMResponse> => ({
      content: 'ok',
      model: 'gpt-4o-mini',
      usage: { promptTokens: 10, completionTokens: 5 },
    }));
    const raw: ILLM = {
      complete,
      async *stream() { yield 'ok'; },
    };

    expect(() =>
      wrapLlmWithQuota(raw, {
        engine,
        billing,
        permissions: { platform: { llm: { models: [] } } },
        pluginId: 'plugin-a',
      }),
    ).toThrow(PermissionError);

    const wrapped = wrapLlmWithQuota(raw, {
      engine,
      billing,
      permissions: { platform: { llm: { models: ['gpt-4o-mini'] } } },
      pluginId: 'plugin-a',
    });

    await expect(wrapped.complete('hi', { model: 'default' })).rejects.toThrow(PermissionError);
    await expect(wrapped.complete('hi', { model: 'gpt-4o' })).rejects.toThrow(PermissionError);
    await expect(wrapped.complete('hi')).rejects.toThrow(PermissionError);
    expect(complete).not.toHaveBeenCalled();
  });

  it('runs PIIRedactionLLM redaction BEFORE computeHardInputCeilingFemto and unredacts stream output AFTER', async () => {
    const { engine } = createEngine();
    const billing = makeBilling();
    const email = 'very.long.private.email.address@example.com';

    let observedPrompt = '';
    const raw: ILLM = {
      complete: vi.fn(async (prompt: string) => {
        observedPrompt = prompt;
        return {
          content: `Echo: ${prompt}`,
          model: 'gpt-4o-mini',
          usage: { promptTokens: 5, completionTokens: 5 },
        };
      }),
      async *stream(prompt: string) {
        observedPrompt = prompt;
        yield `Hello ${prompt}`;
      },
    };

    const admitSpy = vi.spyOn(engine, 'admitAndReserve');
    await engine.upsertPolicy({
      installationId: billing.installationId,
      tenantId: billing.tenantId,
      projectId: billing.projectId,
      scopeType: 'project',
      scopeId: billing.projectId,
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '1000000000', // $1
    });

    const wrapped = wrapLlmWithQuota(raw, {
      engine,
      billing,
      permissions: { platform: { llm: { models: ['gpt-4o-mini'] } } },
      pluginId: 'plugin-a',
      privacyConfig: { enabled: true, mode: 'reversible' },
      rates: {
        uncachedInputFemtoPerToken: 1_000n,
        visibleOutputFemtoPerToken: 1_000n,
      },
      defaultMaxTokens: 10,
    });

    const res = await wrapped.complete(`Contact ${email}`, { model: 'gpt-4o-mini' });
    expect(observedPrompt).not.toContain(email);
    expect(res.content).toContain(email);

    // Expected post-redaction ceiling matches shorter redacted placeholder length, not original email length.
    const postRedactionBytes = Buffer.byteLength(
      JSON.stringify({ prompt: observedPrompt }),
      'utf8',
    );
    const expectedHold = (BigInt(postRedactionBytes + 64 * 2) + 10n) * 1_000n;
    expect(admitSpy).toHaveBeenCalledTimes(2);
    expect(admitSpy.mock.calls[0]![0].metric).toBe('llm.tokens');
    expect(admitSpy.mock.calls[1]![0].metric).toBe('ai.cost_nano_usd');
    expect(admitSpy.mock.calls[1]![0].requestedHoldFemto).toBe(expectedHold);

    const chunks: string[] = [];
    for await (const chunk of wrapped.stream(`Contact ${email}`, { model: 'gpt-4o-mini' })) {
      chunks.push(chunk);
    }
    expect(observedPrompt).not.toContain(email);
    expect(chunks.join('')).toContain(email);
  });

  it('orders tx1 -> brokerWait -> tx_dispatch -> raw I/O -> tx2 and preserves router methods', async () => {
    const { engine } = createEngine();
    const billing = makeBilling();
    await engine.upsertPolicy({
      installationId: billing.installationId,
      tenantId: billing.tenantId,
      projectId: billing.projectId,
      scopeType: 'project',
      scopeId: billing.projectId,
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '1000000000',
    });

    const order: string[] = [];
    const origAdmit = engine.admitAndReserve.bind(engine);
    const origDispatch = engine.authorizeDispatchAttempt.bind(engine);
    const origSettle = engine.settleReservation.bind(engine);
    vi.spyOn(engine, 'admitAndReserve').mockImplementation(async (input) => {
      order.push('tx1');
      return origAdmit(input);
    });
    vi.spyOn(engine, 'authorizeDispatchAttempt').mockImplementation(async (input) => {
      order.push('tx_dispatch');
      return origDispatch(input);
    });
    vi.spyOn(engine, 'settleReservation').mockImplementation(async (input) => {
      order.push('tx2');
      return origSettle(input);
    });

    const rawAdapter: ILLM = {
      complete: vi.fn(async () => {
        order.push('io');
        return {
          content: 'ok',
          model: 'gpt-4o-mini',
          usage: { promptTokens: 4, completionTokens: 2 },
        };
      }),
      async *stream() { yield 'ok'; },
    };

    const routerAdapter: ILLM & Partial<ILLMRouter> = {
      ...rawAdapter,
      getConfiguredTier: () => 'small',
      resolveAdapter: async () => ({
        adapter: rawAdapter,
        model: 'gpt-4o-mini',
        tier: 'small',
      }),
    };

    const wrapped = wrapLlmWithQuota(routerAdapter, {
      engine,
      billing,
      permissions: { platform: { llm: { models: ['gpt-4o-mini'] } } },
      pluginId: 'plugin-a',
      brokerWait: async (fn) => {
        order.push('brokerWait');
        return fn();
      },
      rates: {
        uncachedInputFemtoPerToken: 1_000n,
        visibleOutputFemtoPerToken: 1_000n,
      },
      defaultMaxTokens: 16,
    });

    expect(wrapped.getConfiguredTier?.()).toBe('small');
    const resolved = await wrapped.resolveAdapter!({ tier: 'small' });
    expect(resolved.model).toBe('gpt-4o-mini');

    await resolved.adapter.complete('hello');
    expect(order).toEqual(['tx1', 'tx1', 'brokerWait', 'tx_dispatch', 'io', 'tx2']);
  });

  it('enforces notifier permissions and notifier.deliveries quota (platform_system bypasses)', async () => {
    const { engine } = createEngine();
    const billing = makeBilling();
    await engine.upsertPolicy({
      installationId: billing.installationId,
      tenantId: billing.tenantId,
      projectId: billing.projectId,
      scopeType: 'project',
      scopeId: billing.projectId,
      resource: 'notifier',
      metric: 'notifier.deliveries',
      window: 'day',
      mode: 'hard',
      limitCanonical: '1',
    });

    const notify = vi.fn(async () => {});
    const rawNotifier = { notify, subscribe: vi.fn(() => () => {}) };

    const denied = wrapNotifier(rawNotifier, {
      permissions: { platform: {} },
      pluginId: 'plugin-a',
      lifecycle: { onReady: () => {}, onDispose: () => {}, on: () => {} },
    });
    expect(() => denied.notify).toThrow(PermissionError);

    const allowed = wrapNotifier(rawNotifier, {
      permissions: { platform: { notifier: { emit: true } } },
      pluginId: 'plugin-a',
      lifecycle: { onReady: () => {}, onDispose: () => {}, on: () => {} },
      quotaEngine: engine,
      billing,
    });

    await allowed.notify({ title: '1', body: 'first' });
    expect(notify).toHaveBeenCalledTimes(1);

    let thrown: unknown;
    try {
      await allowed.notify({ title: '2', body: 'second' });
    } catch (err) {
      thrown = err;
    }
    expect(isQuotaExceededError(thrown)).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);

    // platform_system bypasses notifier.deliveries quota.
    const systemNotifier = wrapNotifier(rawNotifier, {
      permissions: { platform: { notifier: { emit: true } } },
      pluginId: 'plugin-a',
      lifecycle: { onReady: () => {}, onDispose: () => {}, on: () => {} },
      quotaEngine: engine,
      billing: makeBilling({ fundingClass: 'platform_system' }),
    });
    await systemNotifier.notify({ title: 'sys', body: 'bypass' });
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('enforces eventBus payload byte & burst limits and cache value byte limits (reads/deletes never blocked)', async () => {
    const { engine } = createEngine();
    const billing = makeBilling();
    const publish = vi.fn(async () => {});
    const rawEventBus = { publish, subscribe: vi.fn(() => () => {}) };

    const eventBus = wrapEventBus(rawEventBus, {
      permissions: { platform: { events: { publish: ['app.*'] } } },
      pluginId: 'plugin-a',
      lifecycle: { onReady: () => {}, onDispose: () => {}, on: () => {} },
      quotaEngine: engine,
      billing,
      eventBusLimits: { publishesPerMin: 1 },
    });

    const oversizedPayload = { data: 'x'.repeat(Number(DEFAULT_EVENT_BUS_MAX_PAYLOAD_BYTES)) };
    await expect(eventBus.publish('app.big', oversizedPayload)).rejects.toSatisfy(isQuotaExceededError);
    expect(publish).not.toHaveBeenCalled();

    await eventBus.publish('app.ok', { ok: true });
    await expect(eventBus.publish('app.second', { ok: true })).rejects.toSatisfy(isQuotaExceededError);

    const sysEventBus = wrapEventBus(rawEventBus, {
      permissions: { platform: { events: { publish: ['app.*'] } } },
      pluginId: 'plugin-a',
      lifecycle: { onReady: () => {}, onDispose: () => {}, on: () => {} },
      quotaEngine: engine,
      billing: makeBilling({ fundingClass: 'platform_system' }),
      eventBusLimits: { publishesPerMin: 1 },
    });
    await sysEventBus.publish('app.sys', oversizedPayload);
    expect(publish).toHaveBeenCalledTimes(2);

    const rawCache = {
      get: vi.fn(async () => 'x'.repeat(Number(DEFAULT_CACHE_MAX_VALUE_BYTES) + 10)),
      set: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
      zadd: vi.fn(async () => {}),
      zrangebyscore: vi.fn(async () => []),
      zrem: vi.fn(async () => {}),
      setIfNotExists: vi.fn(async () => true),
      replaceIfEquals: vi.fn(async () => true),
    } as unknown as Parameters<typeof wrapCache>[0];
    const cache = wrapCache(rawCache, {
      permissions: { platform: { cache: true } },
      pluginId: 'plugin-a',
      lifecycle: { onReady: () => {}, onDispose: () => {}, on: () => {} },
      billing,
    });
    const bigVal = 'a'.repeat(Number(DEFAULT_CACHE_MAX_VALUE_BYTES));
    await expect(cache.set('k', bigVal)).rejects.toSatisfy(isQuotaExceededError);
    await expect(cache.setIfNotExists('k', bigVal)).rejects.toSatisfy(isQuotaExceededError);
    await expect(cache.replaceIfEquals!('k', 'old', bigVal)).rejects.toSatisfy(isQuotaExceededError);
    await expect(cache.zadd('z', 1, bigVal)).rejects.toSatisfy(isQuotaExceededError);
    // Reads and deletes are never blocked.
    await expect(cache.get('k')).resolves.toBeDefined();
    await expect(cache.delete('k')).resolves.toBeUndefined();
  });

  it('fs-shim runs checkDeniedPatterns FIRST and enforces single-write & run-write bounds on write/append/copy/move', async () => {
    const dir = makeTempDir();
    const billing = makeBilling();
    const handle = createQuotaExecutionHandle(billing);

    const fs = createFSShim({
      pluginId: 'plugin-a',
      cwd: dir,
      permissions: { fs: { read: ['**'], write: ['**'] } },
      strictPermissions: true,
      maxSingleWriteBytes: 10n,
      runWriteBytes: 15n,
      quotaExecutionHandle: handle,
    });

    // Denied pattern MUST throw PermissionError before quota check even for oversized payload!
    await expect(fs.writeFile('.env', 'x'.repeat(100))).rejects.toThrow(PermissionError);
    expect(handle.getRunWriteBytes()).toBe(0n);

    // Single write > 10 bytes fails with KB_QUOTA_EXCEEDED.
    await expect(fs.writeFile('too-big.txt', '12345678901')).rejects.toSatisfy(isQuotaExceededError);
    expect(handle.getRunWriteBytes()).toBe(0n);

    // Write 6 bytes (ok), append 4 bytes (total 10 ok), append 1 byte (single 11 > 10 fails).
    await fs.writeFile('a.txt', '123456');
    await fs.writeFile('a.txt', '7890', { append: true });
    await expect(fs.writeFile('a.txt', '1', { append: true })).rejects.toSatisfy(isQuotaExceededError);
    expect(handle.getRunWriteBytes()).toBe(10n);

    // Copy 6-byte file -> run total would be 16 > 15 -> blocked.
    writeFileSync(join(dir, 'src.txt'), 'abcdef');
    await expect(fs.copy('src.txt', 'dst.txt')).rejects.toSatisfy(isQuotaExceededError);
    await expect(fs.move('src.txt', 'moved.txt')).rejects.toSatisfy(isQuotaExceededError);
  });

  it('ctx.invoke.call propagates BillingContext with fresh operationId and settlementOwner=false', async () => {
    const parentBilling = makeBilling({ settlementOwner: true });
    let receivedBilling: BillingContext | undefined;

    const invoke = createInvokeAPI({
      pluginId: 'plugin-a',
      permissions: { invoke: { allow: ['plugin-b'] } },
      billing: parentBilling,
      invoker: (async (_target: string, _input: unknown, opts?: Parameters<typeof readBillingContextFromInvokeOptions>[0]) => {
        receivedBilling = readBillingContextFromInvokeOptions(opts);
        return { ok: true };
      }) as unknown as Parameters<typeof createInvokeAPI>[0]['invoker'],
    });

    await invoke.call('plugin-b', { x: 1 });
    expect(receivedBilling).toBeDefined();
    expect(receivedBilling!.tenantId).toBe(parentBilling.tenantId);
    expect(receivedBilling!.subjectId).toBe(parentBilling.subjectId);
    expect(receivedBilling!.executionId).toBe(parentBilling.executionId);
    expect(receivedBilling!.executingPluginId).toBe('plugin-b');
    expect(receivedBilling!.operationId).not.toBe(parentBilling.operationId);
    expect(receivedBilling!.settlementOwner).toBe(false);
  });

  it('exposes read-only quotas client via createPluginContextV3 creating 0 reservations', async () => {
    const { engine, docs } = createEngine();
    const billing = makeBilling();
    const quotas = createHostQuotasClient(engine, billing);

    const status = await quotas.getStatus({ resource: 'llm' });
    expect(status.parentHealth).toBe('healthy');
    expect(await docs.count('quota_reservations', {})).toBe(0);

    const mockPlatform = createMockPlatform() as unknown as IPlatformAdapters;
    const { context } = createPluginContextV3({
      descriptor: {
        hostType: 'cli',
        pluginId: 'plugin-a',
        pluginVersion: '1.0.0',
        requestId: 'req-1',
        mode: 'secured',
        tenantId: 'ten-1',
        projectId: 'prj-1',
        userId: 'usr-1',
        permissions: {},
        hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
      },
      platform: mockPlatform,
      ui: createMockUI(),
      cwd: makeTempDir(),
      quotaEngine: engine,
      billing,
    });

    const exposedQuotas = (context.platform as { quotas?: typeof quotas }).quotas;
    expect(exposedQuotas).toBeDefined();
    const ctxStatus = await exposedQuotas!.getStatus({ resource: 'llm' });
    expect(ctxStatus.parentHealth).toBe('healthy');
    expect(await docs.count('quota_reservations', {})).toBe(0);
    expect(ErrorEnvelopeError).toBeDefined();
  });
});
