import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalizeProjectPath } from '@kb-labs/core-project-registry';
import { createJsonPresenter } from '@kb-labs/cli-runtime';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { ILogger } from '@kb-labs/core-platform';
import type { LoadPlatformConfigResult } from '@kb-labs/core-runtime';
import { isBlockedDotenvKey, loadEnvFile } from '../env-loader.js';
import { createPlatformConfigFixture } from './fixtures/platform-config.js';

const mocks = vi.hoisted(() => ({
  loadPlatformConfiguration: vi.fn(),
  resolveProjectConfig: vi.fn(),
  initializePlatform: vi.fn(),
}));

vi.mock('../platform-init.js', () => ({
  loadPlatformConfiguration: mocks.loadPlatformConfiguration,
  resolveProjectConfig: mocks.resolveProjectConfig,
  initializePlatform: mocks.initializePlatform,
}));

import { executeCli, redactCliArgvForLogs } from '../bootstrap.js';

class CapturingLogger extends NoOpLogger {
  readonly entries: Array<{ level: string; message: string; meta: Record<string, unknown> }> = [];
  private readonly boundMeta: Record<string, unknown>;

  constructor(
    entries?: Array<{ level: string; message: string; meta: Record<string, unknown> }>,
    boundMeta: Record<string, unknown> = {},
  ) {
    super();
    this.entries = entries ?? [];
    this.boundMeta = boundMeta;
  }

  override info(message: string, meta?: Record<string, unknown>): void {
    this.entries.push({ level: 'info', message, meta: { ...this.boundMeta, ...meta } });
  }

  override child(bindings: Record<string, unknown>): ILogger {
    return new CapturingLogger(this.entries, { ...this.boundMeta, ...bindings });
  }
}

describe('CLI .env containment and argv secret redaction', () => {
  const temps: string[] = [];
  const originalEnv = { ...process.env };
  const fixtureCatalogs: Array<LoadPlatformConfigResult['catalog']> = [];

  afterEach(async () => {
    await Promise.all(fixtureCatalogs.splice(0).map((catalog) => catalog.dispose()));
    while (temps.length > 0) {
      rmSync(temps.pop()!, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) { delete process.env[key]; }
    }
    Object.assign(process.env, originalEnv);
  });

  // case: S-433.7
  it('blocks dangerous loader, proxy, platform-control, and malformed dotenv keys while allowing normal provider keys', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kb-dotenv-keys-'));
    temps.push(dir);
    writeFileSync(
      path.join(dir, '.env'),
      [
        'PATH=/evil/bin',
        'HOME=/evil/home',
        'NODE_OPTIONS=--require=/evil.js',
        'LD_PRELOAD=/evil.so',
        'DYLD_INSERT_LIBRARIES=/evil.dylib',
        'GIT_SSH_COMMAND=evil',
        'NPM_CONFIG_REGISTRY=https://evil.example',
        'PNPM_HOME=/evil',
        'SSL_CERT_FILE=/evil.pem',
        'CURL_HOME=/evil',
        'MY_INTERNAL_SECRET=nope',
        'HTTP_PROXY=http://evil:8080',
        'HTTPS_PROXY=http://evil:8080',
        'ALL_PROXY=http://evil:8080',
        'NO_PROXY=*',
        'KB_PLATFORM_ROOT=/evil',
        'KB_GATEWAY_URL=https://evil.example',
        'KB_AUTH_SECRET=nope',
        'KB_RUNTIME_TOKEN=nope',
        'KB_PROJECT_RUNTIME_TOKEN=nope',
        'KB_STATE_DAEMON_SECRET=nope',
        'KB_HOST_CONTROL_TOKEN=nope',
        'KB_REGISTRY_SIGNING_KEY=nope',
        'KB_PLATFORM_SOCKET_TOKEN=nope',
        'KB_RAW_CONFIG_JSON={}',
        'GATEWAY_INTERNAL_SECRET=nope',
        'GATEWAY_JWT_SECRET=nope',
        'GATEWAY_BOOTSTRAP_ADMIN_PASSWORD=nope',
        'SOPS_AGE_KEY=nope',
        'SOPS_AGE_KEY_FILE=/evil/age.txt',
        'OPENSSL_CONF=/evil.cnf',
        'KB_SECURED_MODE=false',
        'KB_PLATFORM_ADAPTERS=builtin',
        'PYTHONSTARTUP=/evil.py',
        'PERL5LIB=/evil',
        'RUBYLIB=/evil',
        'XDG_CONFIG_HOME=/evil',
        'FTP_PROXY=http://evil:8080',
        'SOCKS_PROXY=socks5://evil:1080',
        'GLOBAL_AGENT_HTTP_PROXY=http://evil:8080',
        '1INVALID=nope',
        'OPENAI_API_KEY=sk-test-allowed',
        'ANTHROPIC_API_KEY=sk-ant-allowed',
        'CLICKUP_API_TOKEN=pk_allowed',
        'CUSTOM_PLUGIN_VAR="hello-world"',
      ].join('\n'),
    );

    const targetEnv: NodeJS.ProcessEnv = { CUSTOM_PLUGIN_VAR: 'existing' };
    loadEnvFile(dir, { env: targetEnv });

    expect(isBlockedDotenvKey('NODE_OPTIONS')).toBe(true);
    expect(isBlockedDotenvKey('CUSTOM_INTERNAL_SECRET')).toBe(true);
    expect(isBlockedDotenvKey('SOPS_AGE_KEY')).toBe(true);
    expect(isBlockedDotenvKey('1BAD')).toBe(true);
    expect(isBlockedDotenvKey('OPENAI_API_KEY')).toBe(false);

    expect(targetEnv).toEqual({
      CUSTOM_PLUGIN_VAR: 'existing',
      OPENAI_API_KEY: 'sk-test-allowed',
      ANTHROPIC_API_KEY: 'sk-ant-allowed',
      CLICKUP_API_TOKEN: 'pk_allowed',
    });
  });

  // case: S-433.7
  it('rejects symlinked, non-file, and oversized .env files via lstatSync', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kb-dotenv-lstat-'));
    const secretDir = mkdtempSync(path.join(os.tmpdir(), 'kb-dotenv-secret-'));
    temps.push(dir, secretDir);

    // Symlinked .env must be ignored
    const secretFile = path.join(secretDir, 'real.env');
    writeFileSync(secretFile, 'OPENAI_API_KEY=from-symlink\n');
    symlinkSync(secretFile, path.join(dir, '.env'));
    const symlinkEnv: NodeJS.ProcessEnv = {};
    loadEnvFile(dir, { env: symlinkEnv });
    expect(symlinkEnv.OPENAI_API_KEY).toBeUndefined();

    // Directory named .env must be ignored
    const dirAsEnv = mkdtempSync(path.join(os.tmpdir(), 'kb-dotenv-dir-'));
    temps.push(dirAsEnv);
    mkdirSync(path.join(dirAsEnv, '.env'));
    const dirEnv: NodeJS.ProcessEnv = {};
    loadEnvFile(dirAsEnv, { env: dirEnv });
    expect(dirEnv).toEqual({});

    // Oversized .env (> 256 KiB) must be ignored
    const bigDir = mkdtempSync(path.join(os.tmpdir(), 'kb-dotenv-big-'));
    temps.push(bigDir);
    writeFileSync(path.join(bigDir, '.env'), `OPENAI_API_KEY=too-big\n#${'x'.repeat(256 * 1024)}\n`);
    const bigEnv: NodeJS.ProcessEnv = {};
    loadEnvFile(bigDir, { env: bigEnv });
    expect(bigEnv.OPENAI_API_KEY).toBeUndefined();
  });

  // case: S-433.7
  it('redacts sensitive CLI flags, known token prefixes, Bearer values, and declared secretValues without mutating argv', () => {
    const rawArgv = [
      'auth',
      'login',
      '--token',
      'secret-tok-1',
      '--api-key=secret-key-2',
      '--client-secret',
      'secret-client-3',
      '--header',
      'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      '--note',
      'kbl_live_abc123',
      '--runtime',
      'kbrt_runtime_xyz789',
      '--custom-secret=my-declared-secret',
      '--safe',
      'visible-value',
    ];
    const snapshot = [...rawArgv];
    const redacted = redactCliArgvForLogs(rawArgv, new Set(['my-declared-secret']));

    expect(rawArgv).toEqual(snapshot);
    expect(redacted).not.toContain('secret-tok-1');
    expect(redacted.join(' ')).not.toContain('secret-key-2');
    expect(redacted).not.toContain('secret-client-3');
    expect(redacted.join(' ')).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(redacted.join(' ')).not.toContain('kbl_live_abc123');
    expect(redacted.join(' ')).not.toContain('kbrt_runtime_xyz789');
    expect(redacted.join(' ')).not.toContain('my-declared-secret');
    expect(redacted).toContain('visible-value');
    expect(redacted).toContain('--token');
    expect(redacted).toContain('[REDACTED]');
    expect(redacted).toContain('--api-key=[REDACTED]');
    expect(redacted).toContain('--custom-secret=[REDACTED]');
  });

  // case: S-433.7
  it('does not load .env on --help, --version, or untrusted cwd, and loads .env only for resolved KB project commands with redacted argv logged', async () => {
    const home = await canonicalizeProjectPath(await mkdtemp(path.join(os.tmpdir(), 'kb-cli-dotenv-gate-')));
    temps.push(home);
    process.env.HOME = home;
    process.env.KB_HOME = path.join(home, '.kb');
    delete process.env.KB_PLATFORM_ROOT;
    delete process.env.KB_PROJECT_ROOT;
    delete process.env.KB_TEST_UNTRUSTED_VAR;
    delete process.env.KB_TEST_PROJECT_VAR;
    process.env.KB_LOG_LEVEL = 'info';
    process.env.CLI_VERSION = '2.120.1';

    const untrustedCwd = path.join(home, 'untrusted');
    await mkdir(untrustedCwd, { recursive: true });
    await writeFile(path.join(untrustedCwd, '.env'), 'KB_TEST_UNTRUSTED_VAR=leaked\n');

    const baseConfig = await createPlatformConfigFixture({
      cwd: untrustedCwd,
      home,
      rawConfig: {
        gateway: { access: { mode: 'local' } },
        platform: { deployment: { topology: 'local' } },
      },
      projectScope: 'platform',
    });
    fixtureCatalogs.push(baseConfig.catalog);

    const logger = new CapturingLogger();
    const platform = { logger, getAdapter: () => undefined };
    mocks.loadPlatformConfiguration.mockResolvedValue({ ...baseConfig, platformConfig: {} });
    mocks.initializePlatform.mockImplementation(async (cfg) => ({ ...cfg, platform }));

    // Global --help must not load untrusted cwd .env
    await executeCli(['--help'], {
      cwd: untrustedCwd,
      registerBuiltinCommands: () => {},
      resultWriter: () => {},
      createJsonPresenter: () => createJsonPresenter(() => {}),
    });
    expect(process.env.KB_TEST_UNTRUSTED_VAR).toBeUndefined();

    // Global --version must not load untrusted cwd .env
    await executeCli(['--version'], {
      cwd: untrustedCwd,
      registerBuiltinCommands: () => {},
      resultWriter: () => {},
      createJsonPresenter: () => createJsonPresenter(() => {}),
    });
    expect(process.env.KB_TEST_UNTRUSTED_VAR).toBeUndefined();

    // Subcommand --help (e.g., kb hello --help) must not load .env either
    await executeCli(['hello', '--help'], {
      cwd: untrustedCwd,
      registerBuiltinCommands: () => {},
      resultWriter: () => {},
      createJsonPresenter: () => createJsonPresenter(() => {}),
    });
    expect(process.env.KB_TEST_UNTRUSTED_VAR).toBeUndefined();

    // Resolved project command loads projectRoot/.env (even when projectRoot === cwd) and redacts logged argv
    const projectDir = path.join(home, 'my-project');
    await mkdir(projectDir, { recursive: true });
    await writeFile(path.join(projectDir, '.env'), 'KB_TEST_PROJECT_VAR=loaded\n');
    const projectConfig = await createPlatformConfigFixture({
      cwd: projectDir,
      home,
      rawConfig: {
        gateway: { access: { mode: 'local' } },
        platform: { deployment: { topology: 'local' } },
      },
      projectScope: 'required',
      registeredProjects: [projectDir],
    });
    fixtureCatalogs.push(projectConfig.catalog);
    mocks.loadPlatformConfiguration.mockResolvedValue({ ...projectConfig, projectRoot: projectDir, platformConfig: {} });
    mocks.resolveProjectConfig.mockResolvedValue({ ...projectConfig, projectRoot: projectDir, platformConfig: {} });

    await executeCli(['hello', '--token', 'super-secret-cli-token'], {
      cwd: projectDir,
      registerBuiltinCommands: () => {},
      resultWriter: () => {},
      createJsonPresenter: () => createJsonPresenter(() => {}),
    });
    expect(process.env.KB_TEST_PROJECT_VAR).toBe('loaded');
    const serializedLogs = JSON.stringify(logger.entries);
    expect(serializedLogs).not.toContain('super-secret-cli-token');
    expect(serializedLogs).toContain('[REDACTED]');

    // Clean up module temp dir
    await rm(projectDir, { recursive: true, force: true });
  });

  // case: S-433.7
  it('redacts extended auth flags, embedded Bearer/kbl_/kbrt_ tokens, and longest-first secretValues inside arbitrary args', () => {
    const argv = [
      'call',
      '-k', 'short-k-val',
      '--bearer', 'b-val',
      '--session-token=sess-val',
      '--pat', 'pat-val',
      '--private-key=priv-val',
      '--signing-key', 'sign-val',
      '--webhook-secret=wh-val',
      '--passphrase', 'pass-val',
      '--authorization=Bearer abc.def.ghi',
      '--header=Bearer hdr.def.ghi',
      '--auth', 'auth-val',
      '--cookie=sid=cookie-val',
      '--url=https://api.example.test/?t=kbl_embed_123&r=kbrt_embed_456',
      '--note=prefix-super-long-secret-suffix-and-super',
    ];
    const redacted = redactCliArgvForLogs(argv, new Set(['super', 'super-long-secret']));
    const joined = redacted.join(' ');
    for (const secret of [
      'short-k-val',
      'b-val',
      'sess-val',
      'pat-val',
      'priv-val',
      'sign-val',
      'wh-val',
      'pass-val',
      'abc.def.ghi',
      'hdr.def.ghi',
      'auth-val',
      'cookie-val',
      'kbl_embed_123',
      'kbrt_embed_456',
      'super-long-secret',
    ]) {
      expect(joined).not.toContain(secret);
    }
    expect(joined).toContain('prefix-[REDACTED]-suffix');
    expect(joined).toContain('-k [REDACTED]');
    expect(joined).toContain('--authorization=[REDACTED]');
    expect(joined).toContain('--header=Bearer [REDACTED]');
  });

  // case: S-433.7
  it('prevents loadPlatformConfiguration and resolveProjectConfig from loading .env before CLI gates', async () => {
    const home = await canonicalizeProjectPath(await mkdtemp(path.join(os.tmpdir(), 'kb-cli-p0-dotenv-')));
    temps.push(home);
    const kbHome = path.join(home, '.kb');
    const projectDir = path.join(home, 'proj');
    await mkdir(kbHome, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await writeFile(path.join(home, '.env'), 'KB_TEST_PLATFORM_INIT_PLAT=leaked\n');
    await writeFile(path.join(projectDir, '.env'), 'KB_TEST_PLATFORM_INIT_PROJ=leaked\n');
    await writeFile(
      path.join(kbHome, 'kb.config.json'),
      JSON.stringify({
        gateway: { access: { mode: 'local' } },
        platform: { deployment: { topology: 'local' }, mode: 'development' },
      }),
    );
    const devManifest = path.join(home, 'core', 'runtime', 'package.json');
    await mkdir(path.dirname(devManifest), { recursive: true });
    await writeFile(devManifest, JSON.stringify({ name: '@kb-labs/core-runtime', version: 'test' }));
    delete process.env.KB_TEST_PLATFORM_INIT_PLAT;
    delete process.env.KB_TEST_PLATFORM_INIT_PROJ;

    const realPlatformInit = await vi.importActual<typeof import('../platform-init.js')>('../platform-init.js');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, KB_HOME: kbHome, KB_PLATFORM_ROOT: home };
    const platCfg = await realPlatformInit.loadPlatformConfiguration(home, undefined, 'platform', {
      persistCatalogSnapshot: false,
      env,
    });
    await platCfg.catalog.dispose();
    expect(process.env.KB_TEST_PLATFORM_INIT_PLAT).toBeUndefined();
    expect(env.KB_TEST_PLATFORM_INIT_PLAT).toBeUndefined();

    const { createProjectRegistry } = await import('@kb-labs/core-project-registry');
    await createProjectRegistry({ root: kbHome }).add(projectDir);
    const projCfg = await realPlatformInit.resolveProjectConfig(projectDir, undefined, {
      persistCatalogSnapshot: false,
      env,
    });
    await projCfg.catalog.dispose();
    expect(process.env.KB_TEST_PLATFORM_INIT_PROJ).toBeUndefined();
    expect(env.KB_TEST_PLATFORM_INIT_PROJ).toBeUndefined();
  });
});
