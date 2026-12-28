import { describe, it, expect, afterEach, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AdapterManifest, IAnalytics, ILLM, IEmbeddings } from '@kb-labs/core-platform';
import { AnalyticsLLM } from '@kb-labs/core-platform';
import { InMemoryAnalyticsBuffer } from '@kb-labs/core-platform/inmemory';
import { ResourceBroker, InMemoryRateLimitBackend, createQueuedLLM } from '@kb-labs/core-resource-broker';
import { PlatformUserConfigSchema, validatePlatformUserConfig } from '../config-schemas.js';
import { createDefaultExecutionPolicyLLM } from '../wrappers/default-execution-policy-llm.js';
import { initPlatform, platform, resetPlatform } from '../index.js';
import { writeTestPlatformReceipt } from './platform-version-fixture.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../');
const ADAPTERS_DIR = path.join(REPO_ROOT, 'adapters');

const KNOWN_RUNTIME_CONTEXTS = new Set(['workspace', 'analytics', 'platformData']);
const SECRET_OPTION_NAMES = new Set([
  'apiKey',
  'secretAccessKey',
  'accessKeyId',
  'password',
  'botToken',
]);

async function startStubHttpServer(
  handler: (reqUrl: string, method: string, body: string) => { status: number; body: unknown },
): Promise<{
  server: Server;
  url: string;
  requests: Array<{
    url: string;
    method: string;
    body: string;
    headers: Record<string, string | string[] | undefined>;
  }>;
}> {
  const requests: Array<{
    url: string;
    method: string;
    body: string;
    headers: Record<string, string | string[] | undefined>;
  }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({
        url: req.url ?? '/',
        method: req.method ?? 'GET',
        body,
        headers: req.headers,
      });
      const result = handler(req.url ?? '/', req.method ?? 'GET', body);
      res.writeHead(result.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result.body));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind stub HTTP server');
  }
  return { server, url: `http://127.0.0.1:${address.port}`, requests };
}

async function listAdapterDirs(): Promise<string[]> {
  const entries = await readdir(ADAPTERS_DIR, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && existsSync(path.join(ADAPTERS_DIR, entry.name, 'package.json')))
    .map((entry) => entry.name)
    .sort();
}

describe('adapter chain end-to-end resolution and propagation', () => {
  const tempRoots: string[] = [];
  const servers: Server[] = [];
  let prevKbHome: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await resetPlatform();
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    }
    if (prevKbHome === undefined) {
      delete process.env.KB_HOME;
    } else {
      process.env.KB_HOME = prevKbHome;
    }
    prevKbHome = undefined;
    for (const dir of tempRoots.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('validates all 21 built adapter manifests, secrets, contexts, and configSchema compatibility', async () => {
    const adapterDirs = await listAdapterDirs();
    expect(adapterDirs).toHaveLength(21);

    for (const dir of adapterDirs) {
      const pkgPath = path.join(ADAPTERS_DIR, dir, 'package.json');
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as {
        name: string;
        version: string;
        kb?: { adapter?: { manifest?: string } };
      };
      const manifestRel = pkg.kb?.adapter?.manifest;
      expect(manifestRel, `${dir} must declare kb.adapter.manifest`).toBeTruthy();

      const manifestAbs = path.join(ADAPTERS_DIR, dir, manifestRel!);
      const manifestSource = await readFile(manifestAbs, 'utf8');
      expect(manifestSource, `${dir} built manifest must be self-contained for static parsing`).toContain('kb.adapter/1');
      expect(manifestSource, `${dir} built manifest must not rely on chunk re-export`).not.toMatch(/export\s*\{\s*manifest\s*\}\s*from\s*['"]\.\/chunk-/);
      const loaded = await import(pathToFileURL(manifestAbs).href) as { manifest?: AdapterManifest };
      const manifest = loaded.manifest;
      expect(manifest, `${dir} built manifest must export manifest`).toBeDefined();
      expect(manifest!.schema, `${dir} schema`).toBe('kb.adapter/1');
      expect(manifest!.version, `${dir} manifest.version must match package.json.version`).toBe(pkg.version);

      for (const ctxName of manifest!.contexts ?? []) {
        expect(
          KNOWN_RUNTIME_CONTEXTS.has(ctxName),
          `${dir} declares unknown runtime context "${ctxName}"`,
        ).toBe(true);
      }

      const schema = manifest!.configSchema ?? {};
      const sampleOptions: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(schema)) {
        if (SECRET_OPTION_NAMES.has(key)) {
          expect(field.secret, `${dir} configSchema.${key} must be marked secret: true`).toBe(true);
        }
        if (field.default !== undefined) {
          sampleOptions[key] = field.default;
        } else if (field.type === 'string') {
          sampleOptions[key] = 'sample';
        } else if (field.type === 'number') {
          sampleOptions[key] = 42;
        } else if (field.type === 'boolean') {
          sampleOptions[key] = true;
        } else if (field.type === 'array') {
          sampleOptions[key] = [];
        } else if (field.type === 'object') {
          sampleOptions[key] = {};
        }
      }

      const rawConfig = {
        platform: {
          adapters: { [dir]: pkg.name },
          adapterOptions: { [dir]: sampleOptions },
        },
      };
      expect(validatePlatformUserConfig(rawConfig), `${dir} config issues`).toEqual([]);
      const parsed = PlatformUserConfigSchema.parse(rawConfig);
      const parsedPlatform = typeof parsed.platform === 'object' ? parsed.platform : undefined;
      expect(parsedPlatform?.adapterOptions?.[dir]).toEqual(sampleOptions);
    }
  });

  it('propagates config options end-to-end through initPlatform into all core local adapters', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'kb-adapter-chain-e2e-'));
    tempRoots.push(tempRoot);
    prevKbHome = process.env.KB_HOME;
    const kbHome = path.join(tempRoot, 'kb-home');
    process.env.KB_HOME = kbHome;

    const projectRoot = path.join(tempRoot, 'project');
    const fakeWorkspaceRoot = path.join(tempRoot, 'workspace');
    await mkdir(projectRoot, { recursive: true });
    await mkdir(path.join(fakeWorkspaceRoot, 'adapters'), { recursive: true });
    writeTestPlatformReceipt(fakeWorkspaceRoot);
    await mkdir(path.join(fakeWorkspaceRoot, 'tools/kb-create/v2/contracts'), { recursive: true });
    await writeFile(
      path.join(fakeWorkspaceRoot, 'tools/kb-create/v2/contracts/platform-layout.json'),
      await readFile(path.join(REPO_ROOT, 'tools/kb-create/v2/contracts/platform-layout.json')),
    );
    await writeFile(path.join(fakeWorkspaceRoot, 'pnpm-workspace.yaml'), 'packages:\n  - "adapters/*"\n');
    const usedAdapterDirs = [
      'fs',
      'sqlite',
      'analytics-sqlite',
      'pino',
      'log-ringbuffer',
      'log-document',
      'eventbus-cache',
      'service-transport-http',
      'openai',
      'workspace-localfs',
      'notifier-router',
      'telegram',
      'state-broker',
    ];
    for (const dir of usedAdapterDirs) {
      const targetDir = path.join(fakeWorkspaceRoot, 'adapters', dir);
      await mkdir(targetDir, { recursive: true });
      await writeFile(
        path.join(targetDir, 'package.json'),
        await readFile(path.join(ADAPTERS_DIR, dir, 'package.json')),
      );
      await symlink(path.join(ADAPTERS_DIR, dir, 'dist'), path.join(targetDir, 'dist'));
    }

    const openaiStub = await startStubHttpServer((reqUrl, _method, reqBody) => {
      if (reqUrl.includes('/chat/completions')) {
        return {
          status: 200,
          body: {
            id: 'chatcmpl-chain-test',
            object: 'chat.completion',
            created: 1,
            model: 'gpt-chain-test',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          },
        };
      }
      if (reqUrl.includes('/embeddings')) {
        const parsed = JSON.parse(reqBody || '{}') as { encoding_format?: string };
        const values = [0.25, 0.5, 0.75, 1];
        const embedding = parsed.encoding_format === 'base64'
          ? Buffer.from(new Float32Array(values).buffer).toString('base64')
          : values;
        return {
          status: 200,
          body: {
            object: 'list',
            model: 'text-embedding-3-small',
            data: [{ object: 'embedding', index: 0, embedding }],
            usage: { prompt_tokens: 2, total_tokens: 2 },
          },
        };
      }
      return { status: 404, body: { error: 'not found' } };
    });
    servers.push(openaiStub.server);

    const serviceStub = await startStubHttpServer(() => ({
      status: 200,
      body: { ping: 'pong' },
    }));
    servers.push(serviceStub.server);

    const stateZsets = new Map<string, Map<string, number>>();
    const stateBrokerStub = await startStubHttpServer((reqUrl, method, body) => {
      const parsedUrl = new URL(reqUrl, 'http://127.0.0.1');
      const zsetMatch = parsedUrl.pathname.match(/^\/state\/(.+)\/zset$/);
      if (zsetMatch) {
        const key = decodeURIComponent(zsetMatch[1]!);
        const payload = JSON.parse(body || '{}') as { score?: number; member?: string };
        let zset = stateZsets.get(key);
        if (!zset) {
          zset = new Map();
          stateZsets.set(key, zset);
        }
        if (method === 'PUT' && payload.member !== undefined && payload.score !== undefined) {
          zset.set(payload.member, payload.score);
        } else if (method === 'DELETE' && payload.member !== undefined) {
          zset.delete(payload.member);
        }
        return { status: 200, body: { ok: true } };
      }
      const rangeMatch = parsedUrl.pathname.match(/^\/state\/(.+)\/range$/);
      if (rangeMatch && method === 'GET') {
        const key = decodeURIComponent(rangeMatch[1]!);
        const min = Number(parsedUrl.searchParams.get('min') ?? '-Infinity');
        const max = Number(parsedUrl.searchParams.get('max') ?? 'Infinity');
        const members = [...(stateZsets.get(key)?.entries() ?? [])]
          .filter(([, score]) => score >= min && score <= max)
          .sort((a, b) => a[1] - b[1])
          .map(([member]) => member);
        return { status: 200, body: members };
      }
      return { status: 200, body: null };
    });
    servers.push(stateBrokerStub.server);

    const telegramCalls: Array<{ url: string; body: string }> = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://api.telegram.org/')) {
        telegramCalls.push({ url, body: String(init?.body ?? '') });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return realFetch(input, init);
    });

    const userConfig = {
      platform: {
        adapters: {
          storage: '@kb-labs/adapters-fs',
          documentDatabase: '@kb-labs/adapters-sqlite',
          kvStore: '@kb-labs/adapters-sqlite/kv',
          vectorStore: '@kb-labs/adapters-sqlite/vector-store',
          analytics: '@kb-labs/adapters-analytics-sqlite',
          logger: '@kb-labs/adapters-pino',
          logRingBuffer: '@kb-labs/adapters-log-ringbuffer',
          logPersistence: '@kb-labs/adapters-log-document',
          cache: '@kb-labs/adapters-state-broker',
          eventBus: '@kb-labs/adapters-eventbus-cache',
          serviceTransport: '@kb-labs/adapters-service-transport-http',
          llm: '@kb-labs/adapters-openai',
          embeddings: '@kb-labs/adapters-openai/embeddings',
          workspace: '@kb-labs/adapters-workspace-localfs',
          notifier: '@kb-labs/notifier-router',
        },
        adapterOptions: {
          storage: { baseDir: 'custom-storage' },
          documentDatabase: { filename: 'custom-db/kb.sqlite', ttlSweepIntervalMs: 0 },
          kvStore: { filename: 'custom-db/kb.sqlite', ttlSweepIntervalMs: 0 },
          vectorStore: { vectorFilename: 'custom-vec/vectors.sqlite' },
          analytics: { dbPath: 'custom-analytics/analytics.sqlite', retentionDays: 7 },
          logger: { level: 'debug', streaming: { enabled: true, bufferSize: 50 } },
          logRingBuffer: { maxSize: 25, ttl: 60_000 },
          logPersistence: { collection: 'chain_logs', batchSize: 1, flushInterval: 20, maxBufferSize: 50 },
          cache: { namespace: 'chain-cache:', timeoutMs: 2500 },
          eventBus: { keyPrefix: 'chain-eb:', pollIntervalMs: 50 },
          serviceTransport: {
            services: { echo: { url: serviceStub.url } },
            timeoutMs: 4000,
            bodyTimeoutMs: 5000,
          },
          llm: {
            apiKey: 'sk-chain-test',
            baseURL: openaiStub.url,
            model: 'gpt-chain-test',
            temperature: 0.25,
            maxTokens: 321,
          },
          embeddings: {
            apiKey: 'sk-chain-test',
            baseURL: openaiStub.url,
            model: 'text-embedding-3-small',
            dimensions: 4,
          },
          workspace: { rootDir: path.join(tempRoot, 'managed-ws'), registryDir: path.join(tempRoot, 'ws-reg') },
          notifier: {
            channels: { ops: { type: 'telegram', botToken: '123456:chain-token', chatId: '-10042' } },
            routing: [{ match: { severity: ['info'] }, channels: ['ops'] }],
          },
        },
      },
    };

    expect(validatePlatformUserConfig(userConfig)).toEqual([]);

    await initPlatform(
      userConfig.platform,
      projectRoot,
      undefined,
      fakeWorkspaceRoot,
      {
        workspaceDevelopment: true,
        workspaceRoot: fakeWorkspaceRoot,
        hostServiceEnvironment: {
          KB_STATE_DAEMON_URL: stateBrokerStub.url,
          KB_STATE_DAEMON_SECRET: 'chain-secret',
        },
        assemblyHook: (container, broker) => {
          const rawLlm = container.getAdapter<ILLM>('llm');
          const analytics = container.getAdapter<IAnalytics>('analytics');
          if (!rawLlm) {
            return {};
          }
          (broker as ResourceBroker).register('llm', {
            rateLimits: { requestsPerMinute: 600, tokensPerMinute: 100_000 },
            executor: async (op, args) => {
              if (op === 'complete') {
                return rawLlm.complete(args[0] as string, args[1] as Parameters<ILLM['complete']>[1]);
              }
              if (op === 'chatWithTools' && rawLlm.chatWithTools) {
                return rawLlm.chatWithTools(
                  args[0] as Parameters<NonNullable<ILLM['chatWithTools']>>[0],
                  args[1] as Parameters<NonNullable<ILLM['chatWithTools']>>[1],
                );
              }
              throw new Error(`unexpected op: ${op}`);
            },
          });
          const queued = createQueuedLLM(broker as ResourceBroker, rawLlm);
          const withAnalytics = analytics ? new AnalyticsLLM(queued, analytics) : queued;
          return {
            llm: createDefaultExecutionPolicyLLM(withAnalytics),
          };
        },
      },
    );

    // Storage writes under platformData/custom-storage
    await platform.storage.write('check.txt', Buffer.from('chain-ok'));
    expect((await platform.storage.read('check.txt'))?.toString('utf8')).toBe('chain-ok');
    expect(existsSync(path.join(fakeWorkspaceRoot, '.kb/data/custom-storage/check.txt'))).toBe(true);
    expect(existsSync(path.join(fakeWorkspaceRoot, '.kb/data/custom-db/kb.sqlite'))).toBe(true);
    expect(existsSync(path.join(fakeWorkspaceRoot, '.kb/data/custom-vec/vectors.sqlite'))).toBe(true);
    expect(existsSync(path.join(fakeWorkspaceRoot, '.kb/data/custom-analytics/analytics.sqlite'))).toBe(true);

    // Logger extension hook wires into logRingBuffer and logPersistence
    platform.logger.info('chain-log-marker', { marker: 'e2e' });
    const ringBuffer = platform.getAdapter<{ query: (q: { search?: string }) => Array<{ message: string }> }>('logRingBuffer');
    expect(ringBuffer?.query({ search: 'chain-log-marker' }).some((r) => r.message === 'chain-log-marker')).toBe(true);

    // LLM options propagate to HTTP wire request
    const llmResponse = await platform.llm.complete('hello chain');
    expect(llmResponse.content).toBe('ok');
    const chatReq = openaiStub.requests.find((r) => r.url.includes('/chat/completions'));
    expect(chatReq).toBeDefined();
    const chatBody = JSON.parse(chatReq!.body) as { model?: string; temperature?: number; max_tokens?: number };
    expect(chatBody.model).toBe('gpt-chain-test');
    expect(chatBody.temperature).toBe(0.25);
    expect(chatBody.max_tokens).toBe(321);

    // Embeddings dimensions propagate end-to-end
    const embeddings = platform.getAdapter<IEmbeddings>('embeddings');
    expect(embeddings?.dimensions).toBe(4);
    const vec = await embeddings?.embed('chain embed');
    expect(Array.from(vec!)).toEqual([0.25, 0.5, 0.75, 1]);
    const embedReq = openaiStub.requests.find((r) => r.url.includes('/embeddings'));
    expect(embedReq).toBeDefined();
    const embedBody = JSON.parse(embedReq!.body) as { model?: string; dimensions?: number };
    expect(embedBody.model).toBe('text-embedding-3-small');
    expect(embedBody.dimensions).toBe(4);

    // ServiceTransport routes to configured loopback service URL
    const transport = platform.getAdapter<{ call: (id: string, req: { path: string }) => Promise<{ ok: boolean; statusCode: number; payload: unknown }> }>('serviceTransport');
    const rpcRes = await transport?.call('echo', { path: '/ping' });
    expect(rpcRes).toMatchObject({ ok: true, statusCode: 200, payload: { ping: 'pong' } });
    expect(serviceStub.requests).toHaveLength(1);

    // Notifier dispatches through eventBus -> state-broker -> telegram channel
    await platform.notifier!.notify({ severity: 'info', title: 'Chain', body: 'Hello' });
    expect(
      stateBrokerStub.requests.some(
        (r) =>
          r.method === 'PUT' &&
          decodeURIComponent(r.url).includes('chain-cache:chain-eb:') &&
          r.headers['x-state-secret'] === 'chain-secret',
      ),
    ).toBe(true);
    await vi.waitFor(
      () => {
        expect(telegramCalls).toHaveLength(1);
        expect(telegramCalls[0]?.url).toContain('123456:chain-token');
      },
      { timeout: 1500 },
    );

    // Verify clean bounded shutdown across all adapters
    await expect(platform.shutdown()).resolves.toBeUndefined();
  });

  it('forwards all LLM options and capabilities through DefaultExecutionPolicyLLM -> AnalyticsLLM -> QueuedLLM', async () => {
    const captured: Array<{ prompt: string; options: Record<string, unknown> }> = [];
    const baseLLM: ILLM = {
      async complete(prompt, options) {
        captured.push({ prompt, options: (options ?? {}) as Record<string, unknown> });
        return {
          content: 'wrapped-ok',
          usage: { promptTokens: 3, completionTokens: 4 },
          model: options?.model ?? 'gpt-default',
        };
      },
      async *stream(prompt, options) {
        captured.push({ prompt, options: (options ?? {}) as Record<string, unknown> });
        yield 'chunk-1';
      },
      async chatWithTools(messages, options) {
        captured.push({ prompt: messages[0]?.content ?? '', options: options as unknown as Record<string, unknown> });
        return {
          content: 'tool-ok',
          usage: { promptTokens: 4, completionTokens: 5 },
          model: options.model ?? 'gpt-default',
          stopReason: 'end_turn',
        };
      },
      getProtocolCapabilities() {
        return { cache: { supported: true, protocol: 'auto_prefix', scopes: ['prefix'] }, stream: { supported: true } };
      },
    };

    const broker = new ResourceBroker(new InMemoryRateLimitBackend());
    broker.register('llm', {
      rateLimits: { requestsPerMinute: 600, tokensPerMinute: 100_000 },
      executor: async (op, args) => {
        if (op === 'complete') {
          return baseLLM.complete(args[0] as string, args[1] as Parameters<ILLM['complete']>[1]);
        }
        throw new Error(`unexpected op: ${op}`);
      },
    });
    const queued = createQueuedLLM(broker, baseLLM);
    const analytics: IAnalytics = new InMemoryAnalyticsBuffer();
    const withAnalytics = new AnalyticsLLM(queued, analytics);
    const wrapped = createDefaultExecutionPolicyLLM(withAnalytics, {
      cache: { mode: 'prefer', scope: 'prefix', ttlSec: 60 },
    });

    const controller = new AbortController();
    const caps = await wrapped.getProtocolCapabilities?.();
    expect(caps).toEqual({
      cache: { supported: true, protocol: 'auto_prefix', scopes: ['prefix'] },
      stream: { supported: true },
    });

    await wrapped.complete('hello', {
      model: 'gpt-custom',
      temperature: 0.4,
      maxTokens: 256,
      systemPrompt: 'be terse',
      signal: controller.signal,
    });
    expect(captured[0]?.options).toMatchObject({
      model: 'gpt-custom',
      temperature: 0.4,
      maxTokens: 256,
      systemPrompt: 'be terse',
      signal: controller.signal,
      execution: { cache: { mode: 'prefer', scope: 'prefix', ttlSec: 60 } },
    });

    const chunks: string[] = [];
    for await (const chunk of wrapped.stream('stream-hello', {
      model: 'gpt-stream',
      temperature: 0.1,
      signal: controller.signal,
    })) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual(['chunk-1']);
    expect(captured[1]?.options).toMatchObject({
      model: 'gpt-stream',
      temperature: 0.1,
      signal: controller.signal,
      execution: { cache: { mode: 'prefer', scope: 'prefix', ttlSec: 60 } },
    });

    await wrapped.chatWithTools!(
      [{ role: 'user', content: 'tool-hello' }],
      { model: 'gpt-tool', temperature: 0.3, maxTokens: 128, tools: [], signal: controller.signal },
    );
    expect(captured[2]?.options).toMatchObject({
      model: 'gpt-tool',
      temperature: 0.3,
      maxTokens: 128,
      signal: controller.signal,
      execution: { cache: { mode: 'prefer', scope: 'prefix', ttlSec: 60 } },
    });

    await broker.shutdown();
  });
});
