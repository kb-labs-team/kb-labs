import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createErrorEnvelope, resolveCliGatewayTarget } from '@kb-labs/core-platform';
import { createJsonPresenter } from '@kb-labs/cli-runtime';
import { createProjectRegistry } from '@kb-labs/core-project-registry';
import { ProjectRegistryError } from '@kb-labs/core-project-registry';
import type { LoadPlatformConfigResult } from '@kb-labs/core-runtime';
import { platform as runtimePlatform } from '@kb-labs/core-runtime';
import { registerBuiltinCommands, registerBuiltinSystemCommands, registry } from '@kb-labs/cli-commands';
import { createPlatformConfigFixture } from './fixtures/platform-config.js';

const mocks = vi.hoisted(() => ({
  loadPlatformConfiguration: vi.fn(),
  resolveProjectConfig: vi.fn(),
  initializePlatform: vi.fn(),
  hasUsablePlatformAuth: vi.fn(),
  resolveActiveGateway: vi.fn(),
  tryResolveGateway: vi.fn(),
  executeViaGateway: vi.fn(),
  logger: {
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(),
    child() { return this; },
  },
}));

vi.mock('../platform-init.js', () => ({
  loadPlatformConfiguration: mocks.loadPlatformConfiguration,
  resolveProjectConfig: mocks.resolveProjectConfig,
  initializePlatform: mocks.initializePlatform,
}));
vi.mock('@kb-labs/cli-runtime/gateway', async (importOriginal) => ({
  ...await importOriginal<typeof import('@kb-labs/cli-runtime/gateway')>(),
  CredentialsManager: class { async load() { return null; } },
  hasUsablePlatformAuth: mocks.hasUsablePlatformAuth,
  resolveActiveGateway: mocks.resolveActiveGateway,
}));
vi.mock('../gateway-executor.js', () => ({
  tryResolveGateway: mocks.tryResolveGateway,
  executeViaGateway: mocks.executeViaGateway,
}));

import { executeCli as executeCliBase } from '../bootstrap.js';

const executeCli: typeof executeCliBase = (args, options = {}) => executeCliBase(args, {
  ...options,
  resultWriter: options.resultWriter ?? ((value, pretty = false) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, pretty ? 2 : undefined)}\n`)),
  createJsonPresenter: options.createJsonPresenter ?? (() => createJsonPresenter((value) => console.log(JSON.stringify(value)))),
});

describe('secured CLI auth ordering', () => {
  let isolatedHome: string | undefined;
  const originalHome = process.env.HOME;
  const originalKbHome = process.env.KB_HOME;
  const originalPlatformRoot = process.env.KB_PLATFORM_ROOT;
  const originalNetOffset = process.env.KB_NET_OFFSET;
  const originalGatewayPort = process.env.GATEWAY_PORT;
  const originalGatewayUrl = process.env.KB_GATEWAY_URL;
  const originalLogStream = process.env.KB_LOG_STREAM;
  const originalOutputMode = process.env.KB_OUTPUT_MODE;
  const originalCliVersion = process.env.CLI_VERSION;
  const originalDiagnostics = process.env.KB_DIAGNOSTICS;
  const originalLogLevel = process.env.KB_LOG_LEVEL;
  let fixtureCatalogs: LoadPlatformConfigResult['catalog'][] = [];

  async function configFixture(cwd: string, rawConfig: Record<string, unknown>, projectScope?: 'required' | 'platform') {
    const loaded = await createPlatformConfigFixture({
      cwd,
      home: isolatedHome!,
      rawConfig,
      ...(projectScope ? { projectScope } : {}),
    });
    fixtureCatalogs.push(loaded.catalog);
    return loaded;
  }

  afterEach(async () => {
    await Promise.all(fixtureCatalogs.map((catalog) => catalog.dispose()));
    fixtureCatalogs = [];
    if (isolatedHome) {await rm(isolatedHome, { recursive: true, force: true });}
    isolatedHome = undefined;
    process.env.HOME = originalHome;
    process.env.KB_HOME = originalKbHome;
    process.env.KB_PLATFORM_ROOT = originalPlatformRoot;
    process.env.KB_NET_OFFSET = originalNetOffset;
    process.env.GATEWAY_PORT = originalGatewayPort;
    process.env.KB_GATEWAY_URL = originalGatewayUrl;
    process.env.KB_LOG_STREAM = originalLogStream;
    process.env.KB_OUTPUT_MODE = originalOutputMode;
    process.env.CLI_VERSION = originalCliVersion;
    process.env.KB_DIAGNOSTICS = originalDiagnostics;
    process.env.KB_LOG_LEVEL = originalLogLevel;
    vi.clearAllMocks();
  });

  beforeEach(() => {
    process.env.CLI_VERSION = '2.120.1';
    mocks.resolveActiveGateway.mockImplementation(({ platformRoot, env }) => resolveCliGatewayTarget(platformRoot, {
      gatewayUrl: env.KB_GATEWAY_URL,
      gatewayPort: env.GATEWAY_PORT,
      gatewayHost: env.GATEWAY_HOST,
      netOffset: Number(env.KB_NET_OFFSET ?? 0),
    }));
  });

  // case: S-031.1, S-041.8
  it('lets auth status report an expired saved session without refreshing it first', async () => {
    isolatedHome = await mkdtemp(path.join(os.tmpdir(), 'kb-cli-expired-session-'));
    process.env.HOME = isolatedHome;
    process.env.KB_HOME = path.join(isolatedHome, '.kb');
    process.env.KB_GATEWAY_URL = 'http://gateway.test';
    process.env.GATEWAY_PORT = '4300';
    delete process.env.KB_PLATFORM_ROOT;
    await mkdir(path.join(isolatedHome, '.kb'), { recursive: true });
    const sessionPath = path.join(isolatedHome, '.kb', 'session.json');
    await writeFile(sessionPath, JSON.stringify({
      gatewayUrl: 'http://gateway.test', accessToken: 'expired-access', refreshToken: 'valid-refresh',
      expiresAt: 0, email: 'member@example.test',
    }));
    const rawConfig = { gateway: { access: { mode: 'secured' } } };
    mocks.loadPlatformConfiguration.mockResolvedValue(await configFixture(isolatedHome, rawConfig));
    mocks.initializePlatform.mockResolvedValue({
      platform: { logger: mocks.logger, getAdapter: () => undefined }, platformConfig: {},
      rawConfig: { gateway: { access: { mode: 'secured' } } }, effectiveConfig: {},
      platformRoot: isolatedHome, projectRoot: undefined,
    });
    mocks.hasUsablePlatformAuth.mockImplementation(async () => {
      await writeFile(sessionPath, JSON.stringify({
        gatewayUrl: 'http://gateway.test', accessToken: 'refreshed-access', refreshToken: 'next-refresh',
        expiresAt: Date.now() + 900_000, email: 'member@example.test',
      }));
      return { authenticated: true };
    });
    const records: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((record: string | Uint8Array) => {
      records.push(String(record));
      return true;
    }) as typeof process.stdout.write);

    const exitCode = await executeCli(['auth', 'status', '--json'], { cwd: isolatedHome });

    expect(exitCode).toBe(0);
    expect(records).toHaveLength(1);
    expect(JSON.parse(records[0]!).data.sessions[0]).toMatchObject({
      authenticated: true, tokenExpired: true, email: 'member@example.test',
    });
    expect(mocks.hasUsablePlatformAuth).not.toHaveBeenCalled();
  });

  // case: S-041.7, S-041.17, S-203.15
  it('returns the auth envelope from an unregistered project directory before project resolution', async () => {
    isolatedHome = await mkdtemp(path.join(os.tmpdir(), 'kb-cli-secured-auth-'));
    process.env.HOME = isolatedHome;
    process.env.KB_HOME = path.join(isolatedHome, '.kb');
    delete process.env.KB_GATEWAY_URL;
    delete process.env.KB_PLATFORM_ROOT;
    process.env.GATEWAY_PORT = '4300';
    process.env.KB_NET_OFFSET = '200';
    process.env.KB_DIAGNOSTICS = 'agent';
    process.env.KB_LOG_LEVEL = 'warn';

    const rawConfig = {
      gateway: { access: { mode: 'secured' } },
      platform: { adapterOptions: { serviceTransport: { services: { gateway: { url: 'http://127.0.0.1:4000' } } } } },
    };
    mocks.loadPlatformConfiguration.mockResolvedValue(await configFixture(
      path.join(isolatedHome, 'unregistered-project'), rawConfig,
    ));
    mocks.hasUsablePlatformAuth.mockResolvedValue({ authenticated: false });
    const diagnostic = vi.spyOn(runtimePlatform.logger, 'warn');

    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});

    const exitCode = await executeCli(['config', 'show', '--json'], {
      cwd: path.join(isolatedHome, 'unregistered-project'),
    });

    const records = stdout.mock.calls.map(([record]) => String(record));
    expect(exitCode).toBe(1);
    expect(records).toHaveLength(1);
    expect(JSON.parse(records[0]!)).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_REQUIRED',
        message: 'Authentication is required.',
        hint: createErrorEnvelope('KB_AUTH_REQUIRED', {
          details: { gatewayUrl: 'http://127.0.0.1:4500' },
        }).hint,
      },
    });
    const contextRecord = diagnostic.mock.calls.find(([message]) => message === 'CLI resolved invocation context')?.[1];
    expect(diagnostic.mock.calls.filter(([message]) => message === 'CLI resolved invocation context')).toHaveLength(1);
    expect(contextRecord).toMatchObject({
      accessMode: 'secured',
      platformConfigSource: path.join(isolatedHome, '.kb', 'kb.config.json'),
      commandPath: 'config show',
    });
    expect(JSON.parse(records[0]!).error.correlationId).toBe(contextRecord?.correlationId);
    expect(mocks.loadPlatformConfiguration).toHaveBeenCalledExactlyOnceWith(
      path.join(isolatedHome, 'unregistered-project'),
      undefined,
      'platform',
    );
    expect(mocks.resolveProjectConfig).not.toHaveBeenCalled();
    expect(mocks.initializePlatform).not.toHaveBeenCalled();
    expect(mocks.tryResolveGateway).not.toHaveBeenCalled();
    expect(mocks.executeViaGateway).not.toHaveBeenCalled();
  });

  // case: S-041.17
  it('denies project registration when the access mode cannot be resolved', async () => {
    isolatedHome = await mkdtemp(path.join(os.tmpdir(), 'kb-cli-unknown-access-mode-'));
    process.env.HOME = isolatedHome;
    process.env.KB_HOME = path.join(isolatedHome, '.kb');
    delete process.env.KB_GATEWAY_URL;
    delete process.env.KB_PLATFORM_ROOT;
    process.env.GATEWAY_PORT = '4300';
    process.env.KB_NET_OFFSET = '200';
    const project = path.join(isolatedHome, 'anonymous-project');
    await mkdir(project, { recursive: true });
    const rawConfig = { gateway: { access: {} } };
    mocks.loadPlatformConfiguration.mockResolvedValue(await configFixture(isolatedHome, rawConfig));
    mocks.hasUsablePlatformAuth.mockResolvedValue({ authenticated: false });
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});

    const exitCode = await executeCli(['project', 'add', project, '--json'], { cwd: isolatedHome });

    expect(exitCode).toBe(1);
    expect(stdout.mock.calls).toHaveLength(1);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_REQUIRED',
        hint: createErrorEnvelope('KB_AUTH_REQUIRED', { details: { gatewayUrl: 'http://127.0.0.1:4500' } }).hint,
      },
    });
    expect(mocks.hasUsablePlatformAuth).not.toHaveBeenCalled();
    expect(mocks.resolveProjectConfig).not.toHaveBeenCalled();
    expect(mocks.initializePlatform).not.toHaveBeenCalled();
  });

  // case: S-041.17
  it('joins project-resolution failures to the same resolved context record', async () => {
    isolatedHome = await mkdtemp(path.join(os.tmpdir(), 'kb-cli-project-error-context-'));
    process.env.HOME = isolatedHome;
    process.env.KB_HOME = path.join(isolatedHome, '.kb');
    process.env.KB_DIAGNOSTICS = 'agent';
    process.env.KB_LOG_LEVEL = 'warn';
    delete process.env.KB_GATEWAY_URL;
    delete process.env.KB_PLATFORM_ROOT;
    process.env.GATEWAY_PORT = '4300';
    process.env.KB_NET_OFFSET = '200';

    const rawConfig = { gateway: { access: { mode: 'secured' } } };
    mocks.loadPlatformConfiguration.mockResolvedValue(await configFixture(
      path.join(isolatedHome, 'unregistered-project'), rawConfig,
    ));
    mocks.hasUsablePlatformAuth.mockResolvedValue({ authenticated: true });
    mocks.resolveProjectConfig.mockRejectedValue(new ProjectRegistryError(
      { code: 'KB_PROJECT_UNKNOWN', details: { path: 'unregistered' } }, 'No registered project matches this directory.',
    ));
    const diagnostic = vi.spyOn(runtimePlatform.logger, 'warn');
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});

    const exitCode = await executeCli(['config', 'show', '--json'], {
      cwd: path.join(isolatedHome, 'unregistered-project'),
    });

    const records = stdout.mock.calls.map(([record]) => String(record));
    expect(exitCode).toBe(1);
    expect(records).toHaveLength(1);
    const envelope = JSON.parse(records[0]!).error;
    expect(envelope.code).toBe('KB_PROJECT_UNKNOWN');
    const contextRecord = diagnostic.mock.calls.find(([message]) => message === 'CLI resolved invocation context')?.[1];
    expect(diagnostic.mock.calls.filter(([message]) => message === 'CLI resolved invocation context')).toHaveLength(1);
    expect(contextRecord).toMatchObject({
      accessMode: 'secured',
      platformConfigSource: path.join(isolatedHome, '.kb', 'kb.config.json'),
      commandPath: 'config show',
      projectResolution: { cwd: path.join(isolatedHome, 'unregistered-project') },
    });
    expect(envelope.correlationId).toBe(contextRecord?.correlationId);
  });

  it('joins configuration-resolution failures to a context record with unresolved provenance', async () => {
    isolatedHome = await mkdtemp(path.join(os.tmpdir(), 'kb-cli-config-error-context-'));
    process.env.HOME = isolatedHome;
    process.env.KB_DIAGNOSTICS = 'agent';
    process.env.KB_LOG_LEVEL = 'warn';
    mocks.loadPlatformConfiguration.mockRejectedValue(new Error('invalid configuration'));
    const diagnostic = vi.spyOn(runtimePlatform.logger, 'warn');
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});

    const exitCode = await executeCli(['config', 'show', '--json'], { cwd: isolatedHome });

    const records = stdout.mock.calls.map(([record]) => String(record));
    expect(exitCode).toBe(1);
    expect(records).toHaveLength(1);
    const envelope = JSON.parse(records[0]!).error;
    const contextRecord = diagnostic.mock.calls.find(([message]) => message === 'CLI resolved invocation context')?.[1];
    expect(diagnostic.mock.calls.filter(([message]) => message === 'CLI resolved invocation context')).toHaveLength(1);
    expect(contextRecord).toMatchObject({
      accessMode: 'unknown',
      platformConfigSource: 'unresolved',
      commandPath: 'config show',
      projectResolution: { cwd: isolatedHome },
    });
    expect(envelope.correlationId).toBe(contextRecord?.correlationId);
  });

  // case: S-041.7, S-041.17, S-007.4
  it('gates every registered session-protected system command before project resolution in either project context', async () => {
    isolatedHome = await mkdtemp(path.join(os.tmpdir(), 'kb-cli-registry-auth-'));
    process.env.HOME = isolatedHome;
    process.env.KB_HOME = path.join(isolatedHome, '.kb');
    process.env.GATEWAY_PORT = '4300';
    process.env.KB_NET_OFFSET = '200';
    delete process.env.KB_GATEWAY_URL;
    delete process.env.KB_PLATFORM_ROOT;

    registerBuiltinSystemCommands();
    await registerBuiltinCommands({
      cwd: path.resolve(import.meta.dirname, '../../../../../'),
      platformRoot: path.resolve(import.meta.dirname, '../../../../../'),
      projectRoot: path.resolve(import.meta.dirname, '../../../../../'),
      resolvePlatformVersion: async () => 'test',
    });
    const commands = registry.listProtectionCommands()
      .filter(({ requiresSession }) => requiresSession)
      .map(({ path }) => path);
    expect(commands.length).toBeGreaterThan(0);
    mocks.hasUsablePlatformAuth.mockResolvedValue({ authenticated: false });
    const registeredProjectRoot = path.join(isolatedHome, 'registered-project');
    const unregisteredProjectRoot = path.join(isolatedHome, 'unregistered-project');
    await mkdir(registeredProjectRoot, { recursive: true });
    await mkdir(unregisteredProjectRoot, { recursive: true });
    const projectRegistry = createProjectRegistry({ root: path.join(isolatedHome, '.kb') });
    await projectRegistry.add(registeredProjectRoot);
    await projectRegistry.list();
    const rawConfig = { gateway: { access: { mode: 'secured' } } };
    mocks.loadPlatformConfiguration.mockImplementation(async (cwd: string) => configFixture(cwd, rawConfig));
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});

    for (const cwd of [registeredProjectRoot, unregisteredProjectRoot]) {
      for (const commandPath of commands) {
        const before = stdout.mock.calls.length;
        const exitCode = await executeCli([...commandPath, '--json'], { cwd });
        const records = stdout.mock.calls.slice(before).map(([record]) => String(record));

        expect(exitCode, commandPath.join(' ')).toBe(1);
        expect(records, commandPath.join(' ')).toHaveLength(1);
        expect(JSON.parse(records[0]!)).toMatchObject({ ok: false, error: {
          code: 'KB_AUTH_REQUIRED',
          message: 'Authentication is required.',
          hint: createErrorEnvelope('KB_AUTH_REQUIRED', {
            details: { gatewayUrl: 'http://127.0.0.1:4500' },
          }).hint,
        } });
      }
    }

    expect(mocks.resolveProjectConfig).not.toHaveBeenCalled();
    expect(mocks.initializePlatform).not.toHaveBeenCalled();
    expect(mocks.tryResolveGateway).not.toHaveBeenCalled();
    expect(mocks.executeViaGateway).not.toHaveBeenCalled();
  });

  // case: S-203.16
  it('returns the catalogued GATEWAY_PORT config error before the auth hint', async () => {
    isolatedHome = await mkdtemp(path.join(os.tmpdir(), 'kb-cli-invalid-gateway-port-'));
    process.env.HOME = isolatedHome;
    process.env.KB_HOME = path.join(isolatedHome, '.kb');
    process.env.GATEWAY_PORT = '4000oops';
    process.env.KB_DIAGNOSTICS = 'agent';
    process.env.KB_LOG_LEVEL = 'warn';
    delete process.env.KB_GATEWAY_URL;
    delete process.env.KB_PLATFORM_ROOT;
    delete process.env.KB_NET_OFFSET;

    const rawConfig = { gateway: { access: { mode: 'secured' } } };
    mocks.loadPlatformConfiguration.mockResolvedValue(await configFixture(isolatedHome, rawConfig));
    mocks.hasUsablePlatformAuth.mockResolvedValue({ authenticated: false });
    const diagnostic = vi.spyOn(runtimePlatform.logger, 'warn');
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});

    const exitCode = await executeCli(['config', 'show', '--json'], { cwd: isolatedHome });
    const records = stdout.mock.calls.map(([record]) => String(record));

    expect(exitCode).toBe(1);
    expect(records).toHaveLength(1);
    expect(JSON.parse(records[0]!)).toMatchObject({
      ok: false,
      error: { code: 'KB_CONFIG_INVALID', message: expect.stringContaining('GATEWAY_PORT') },
    });
    const envelope = JSON.parse(records[0]!).error;
    const contextRecord = diagnostic.mock.calls.find(([message]) => message === 'CLI resolved invocation context')?.[1];
    expect(contextRecord).toMatchObject({ accessMode: 'secured', commandPath: 'config show' });
    expect(envelope.correlationId).toBe(contextRecord?.correlationId);
    expect(mocks.hasUsablePlatformAuth).not.toHaveBeenCalled();
  });

  // case: S-203.2, S-047.3
  it('returns one JSON error envelope when a removed plugin command is unknown', async () => {
    isolatedHome = await mkdtemp(path.join(os.tmpdir(), 'kb-cli-secured-unknown-'));
    process.env.HOME = isolatedHome;
    process.env.KB_HOME = path.join(isolatedHome, '.kb');
    delete process.env.KB_PLATFORM_ROOT;
    delete process.env.KB_NET_OFFSET;
    delete process.env.GATEWAY_PORT;
    delete process.env.GATEWAY_HOST;
    delete process.env.KB_GATEWAY_URL;

    const rawConfig = { gateway: { access: { mode: 'local' } } };
    mocks.loadPlatformConfiguration.mockResolvedValue(await configFixture(isolatedHome, rawConfig));
    mocks.initializePlatform.mockResolvedValue({
      platform: { logger: mocks.logger, getAdapter: () => undefined }, platformConfig: {}, rawConfig, effectiveConfig: rawConfig,
      platformRoot: isolatedHome, projectRoot: undefined,
    });
    mocks.hasUsablePlatformAuth.mockResolvedValue(false);

    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitCode = await executeCli(['commit', 'plan', 'show', '--json'], { cwd: isolatedHome });
    const records = stdout.mock.calls.map(([record]) => String(record));

    expect(exitCode).toBe(2);
    expect(JSON.parse(records[0]!)).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_UNKNOWN_COMMAND', message: 'Unknown command: commit plan show' },
    });
    expect(mocks.hasUsablePlatformAuth).not.toHaveBeenCalled();
    expect(mocks.resolveProjectConfig).not.toHaveBeenCalled();
  });

  // case: S-041.10
  it('uses generated effective local access mode before the session gate', async () => {
    isolatedHome = await mkdtemp(path.join(os.tmpdir(), 'kb-cli-generated-local-mode-'));
    process.env.HOME = isolatedHome;
    process.env.KB_HOME = path.join(isolatedHome, '.kb');
    process.env.KB_PLATFORM_ROOT = isolatedHome;
    process.env.GATEWAY_PORT = '4300';
    process.env.KB_NET_OFFSET = '200';
    delete process.env.KB_GATEWAY_URL;
    await mkdir(process.env.KB_HOME, { recursive: true });

    const project = path.join(isolatedHome, 'registered-project');
    await mkdir(project, { recursive: true });
    const registry = createProjectRegistry({ root: process.env.KB_HOME });
    await registry.add(project);

    const loaded = await configFixture(project, {});
    const effectiveConfig = { gateway: { access: { mode: 'local' } } };
    mocks.loadPlatformConfiguration.mockResolvedValue({
      ...loaded,
      rawConfig: {},
      effectiveConfig,
    });
    mocks.initializePlatform.mockResolvedValue({
      platform: { logger: mocks.logger, getAdapter: () => undefined },
      platformConfig: {}, rawConfig: {}, effectiveConfig,
      platformRoot: isolatedHome, projectRoot: project,
    });
    mocks.resolveProjectConfig.mockReset();
    const records: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((record: string | Uint8Array) => {
      records.push(String(record));
      return true;
    }) as typeof process.stdout.write);

    const exitCode = await executeCli(['project', 'list', '--json'], { cwd: project });

    expect(exitCode).toBe(0);
    expect(JSON.parse(records[0]!)).toMatchObject({
      ok: true,
      data: { projects: [expect.objectContaining({ path: expect.stringContaining('/registered-project') })], total: 1 },
    });
    records.length = 0;

    const showExitCode = await executeCli(['project', 'show', '--json'], { cwd: project });

    expect(showExitCode).toBe(0);
    expect(JSON.parse(records[0]!)).toMatchObject({
      ok: true,
      data: { project: expect.objectContaining({ path: expect.stringContaining('/registered-project') }) },
    });
    expect(mocks.hasUsablePlatformAuth).not.toHaveBeenCalled();
  });

  // case: S-433.4
  it('dispatches marketplace trust grant --scope project from / using explicit --project-id and KB_PROJECT_ID', async () => {
    isolatedHome = await mkdtemp(path.join(os.tmpdir(), 'kb-cli-explicit-project-grant-'));
    const previousProjectId = process.env.KB_PROJECT_ID;
    process.env.HOME = isolatedHome;
    process.env.KB_HOME = path.join(isolatedHome, '.kb');
    process.env.KB_PLATFORM_ROOT = isolatedHome;
    delete process.env.KB_NET_OFFSET;
    delete process.env.GATEWAY_PORT;
    delete process.env.GATEWAY_HOST;
    delete process.env.KB_PROJECT_ID;
    await mkdir(process.env.KB_HOME, { recursive: true });

    const targetProject = path.join(isolatedHome, 'remote-project');
    await mkdir(targetProject, { recursive: true });
    const projectRegistry = createProjectRegistry({ root: process.env.KB_HOME });
    const registered = await projectRegistry.add(targetProject);

    const seenRequests: string[] = [];
    const seenPackagesQueries: string[] = [];
    const seenGrantBodies: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      seenRequests.push(`${req.method} ${req.url}`);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/v1/marketplace/packages') {
        seenPackagesQueries.push(url.search);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          entries: [{
            id: '@kb-labs/commit',
            version: '2.121.0',
            primaryKind: 'plugin',
            source: 'marketplace',
            artifactSha256: 'd'.repeat(64),
            resolvedPath: '.kb/marketplace/plugins/commit',
          }],
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === `/api/v1/projects/${registered.project.id}/rest/plugins/registry`) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          data: {
            manifests: [{
              pluginId: '@kb-labs/commit',
              manifest: { permissions: { platform: { llm: true } } },
            }],
          },
        }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/marketplace/trust/grant') {
        let raw = '';
        req.on('data', (chunk) => { raw += String(chunk); });
        req.on('end', () => {
          seenGrantBodies.push(JSON.parse(raw) as Record<string, unknown>);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: { grant: { id: '@kb-labs/commit', mode: 'pinned' } } }));
        });
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'KB_NOT_FOUND', message: 'Not found' } }));
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });

    try {
      const address = server.address() as AddressInfo;
      const gatewayUrl = `http://127.0.0.1:${address.port}`;
      process.env.GATEWAY_HOST = '127.0.0.1';
      process.env.GATEWAY_PORT = String(address.port);
      process.env.KB_GATEWAY_URL = gatewayUrl;
      const rawConfig = { gateway: { access: { mode: 'local' } } };
      const loaded = await configFixture(isolatedHome, rawConfig, 'platform');
      mocks.loadPlatformConfiguration.mockResolvedValue({ ...loaded, rawConfig, effectiveConfig: rawConfig });
      mocks.resolveProjectConfig.mockResolvedValue({
        ...loaded,
        projectScope: 'required',
        projectRoot: registered.project.path,
        rawConfig,
        effectiveConfig: rawConfig,
      });
      mocks.initializePlatform.mockResolvedValue({
        platform: { logger: mocks.logger, getAdapter: () => undefined },
        platformConfig: {},
        rawConfig,
        effectiveConfig: rawConfig,
        platformRoot: isolatedHome,
        projectRoot: registered.project.path,
      });

      const records: string[] = [];
      const resultWriter = (value: unknown) => { records.push(typeof value === 'string' ? value : JSON.stringify(value)); };

      const flagExitCode = await executeCli(
        ['marketplace', 'trust', 'grant', '@kb-labs/commit', '--scope', 'project', '--project-id', registered.project.id, '--gateway-url', gatewayUrl, '--json'],
        { cwd: '/', env: { ...process.env }, resultWriter },
      );
      expect(flagExitCode, JSON.stringify({ seenRequests, seenPackagesQueries, seenGrantBodies, records })).toBe(0);
      expect(JSON.parse(records.at(-1)!)).toMatchObject({ ok: true, data: { grant: { id: '@kb-labs/commit', mode: 'pinned' } } });

      const envExitCode = await executeCli(
        ['marketplace', 'trust', 'grant', '@kb-labs/commit', '--scope', 'project', '--gateway-url', gatewayUrl, '--json'],
        { cwd: '/', env: { ...process.env, KB_PROJECT_ID: registered.project.id }, resultWriter },
      );
      expect(envExitCode).toBe(0);
      expect(JSON.parse(records.at(-1)!)).toMatchObject({ ok: true, data: { grant: { id: '@kb-labs/commit', mode: 'pinned' } } });

      expect(mocks.resolveProjectConfig).toHaveBeenCalledTimes(2);
      for (const call of mocks.resolveProjectConfig.mock.calls) {
        expect(call[0]).toBe(registered.project.path);
        expect(call[2]).toMatchObject({ projectId: registered.project.id });
      }
      expect(seenPackagesQueries).toHaveLength(2);
      for (const query of seenPackagesQueries) {
        const params = new URLSearchParams(query);
        expect(params.get('scope')).toBe('project');
        expect(params.get('projectRoot')).toBe(registered.project.path);
      }
      expect(seenGrantBodies).toHaveLength(2);
      for (const body of seenGrantBodies) {
        expect(body).toMatchObject({
          id: '@kb-labs/commit',
          scope: 'project',
          projectId: registered.project.id,
          projectRoot: registered.project.path,
        });
      }
    } finally {
      if (previousProjectId === undefined) { delete process.env.KB_PROJECT_ID; }
      else { process.env.KB_PROJECT_ID = previousProjectId; }
      await new Promise<void>((resolve, reject) => {
        server.close((err) => { if (err) { reject(err); } else { resolve(); } });
      });
    }
  });
});
