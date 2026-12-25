import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { KBPlatform } from '../client.js';
import {
  ActivityClient,
  assertSenderCloudSyncAllowed,
  filterSenderCloudMetadataPaths,
  isAllowedSenderCloudMetadataPath,
  isLoopbackEndpoint,
  resolveEffectiveResidency,
} from '../adapters/activity.js';

describe('SDK sender-side local-only zero-egress guard (S-425.1)', () => {
  let prevResidency: string | undefined;
  let fetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    prevResidency = process.env.KB_PROJECT_EXECUTION_RESIDENCY;
    delete process.env.KB_PROJECT_EXECUTION_RESIDENCY;
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: true, data: { value: 'ok' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevResidency === undefined) {
      delete process.env.KB_PROJECT_EXECUTION_RESIDENCY;
    } else {
      process.env.KB_PROJECT_EXECUTION_RESIDENCY = prevResidency;
    }
  });

  // case: S-425.1
  it('blocks remote KBPlatform.call before fetch when executionResidency is local-only', async () => {
    const platform = new KBPlatform({
      endpoint: 'https://cloud.kb-labs.example',
      apiKey: 'secret-token',
      executionResidency: 'local-only',
      projectId: 'proj-local',
    });

    await expect(platform.call('llm', 'complete', 'hi')).rejects.toThrow(
      'Remote platform egress refused: project execution residency is locked to local-only.',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // case: S-425.1
  it('blocks remote KBPlatform.call before fetch when KB_PROJECT_EXECUTION_RESIDENCY env is local-only', async () => {
    process.env.KB_PROJECT_EXECUTION_RESIDENCY = 'local-only';
    const platform = new KBPlatform({
      endpoint: 'https://cloud.kb-labs.example',
      apiKey: 'secret-token',
    });

    await expect(platform.call('cache', 'get', 'k')).rejects.toThrow(
      'Remote platform egress refused: project execution residency is locked to local-only.',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // case: S-425.1
  it('blocks telemetry egress before fetch when local-only is active even for loopback endpoints', async () => {
    const onError = vi.fn();
    const platform = new KBPlatform({
      endpoint: 'http://127.0.0.1:4000',
      apiKey: 'secret-token',
      executionResidency: 'local-only',
      onError,
    });

    platform.telemetry.event('run.completed', { ok: true });
    await platform.telemetry.flush();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]?.message).toBe(
      'Telemetry egress refused: project execution residency is locked to local-only.',
    );
  });

  // case: S-425.1
  it('blocks telemetry egress before fetch when KB_PROJECT_EXECUTION_RESIDENCY=local-only', async () => {
    process.env.KB_PROJECT_EXECUTION_RESIDENCY = 'local-only';
    const onError = vi.fn();
    const platform = new KBPlatform({
      endpoint: 'http://localhost:4000',
      apiKey: 'secret-token',
      onError,
    });

    platform.telemetry.event('metric.sample', { v: 1 });
    await platform.telemetry.flush();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]?.message).toBe(
      'Telemetry egress refused: project execution residency is locked to local-only.',
    );
  });

  // case: S-425.1
  it('blocks remote ActivityClient requests before fetch when local-only is active', async () => {
    const platform = new KBPlatform({
      endpoint: 'https://cloud.kb-labs.example',
      apiKey: 'secret-token',
      executionResidency: 'local-only',
      projectId: 'proj-local',
    });
    const activity = platform.activity('proj-local');

    await expect(activity.read('act-1')).rejects.toThrow(
      'Remote platform egress refused: project execution residency is locked to local-only.',
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    process.env.KB_PROJECT_EXECUTION_RESIDENCY = 'local-only';
    const direct = new ActivityClient('https://cloud.kb-labs.example', 'secret-token', 'proj-local');
    await expect(direct.read('act-2')).rejects.toThrow(
      'Remote platform egress refused: project execution residency is locked to local-only.',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // case: S-425.1
  it('permits loopback KBPlatform.call and ActivityClient requests under local-only residency', async () => {
    for (const endpoint of ['http://127.0.0.1:4000', 'http://localhost:4000', 'http://[::1]:4000']) {
      expect(isLoopbackEndpoint(endpoint)).toBe(true);
    }
    expect(isLoopbackEndpoint('https://127.0.0.1.evil.example')).toBe(false);
    expect(isLoopbackEndpoint('https://localhost.evil.example')).toBe(false);
    expect(isLoopbackEndpoint('not-a-url')).toBe(false);

    process.env.KB_PROJECT_EXECUTION_RESIDENCY = 'local-only';
    expect(resolveEffectiveResidency(undefined)).toBe('local-only');
    // Authoritative launcher env hard lock cannot be weakened by client options (P0-4 / S-425.1).
    expect(resolveEffectiveResidency('prefer-local')).toBe('local-only');
    expect(resolveEffectiveResidency('prefer-cloud')).toBe('local-only');

    const platform = new KBPlatform({
      endpoint: 'http://[::1]:4000',
      apiKey: 'secret-token',
      executionResidency: 'local-only',
    });
    await platform.call('cache', 'get', 'k');
    await platform.activity('proj-local').read('act-1');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  // case: S-425.1
  it('blocks sender-side cloud sync under local-only residency and strips sensitive/traversal paths', () => {
    // Precedence: env local-only overrides any weaker client config
    process.env.KB_PROJECT_EXECUTION_RESIDENCY = 'local-only';
    expect(resolveEffectiveResidency('prefer-cloud')).toBe('local-only');
    expect(resolveEffectiveResidency('prefer-local')).toBe('local-only');
    expect(() => assertSenderCloudSyncAllowed('prefer-cloud')).toThrow(
      'Cloud sync refused: project execution residency is locked to local-only.',
    );
    expect(() => filterSenderCloudMetadataPaths(['README.md'], 'prefer-cloud')).toThrow(
      'Cloud sync refused: project execution residency is locked to local-only.',
    );

    // Client-level local-only blocks even when env is prefer-cloud
    process.env.KB_PROJECT_EXECUTION_RESIDENCY = 'prefer-cloud';
    expect(resolveEffectiveResidency('local-only')).toBe('local-only');
    expect(() => assertSenderCloudSyncAllowed('local-only')).toThrow(
      'Cloud sync refused: project execution residency is locked to local-only.',
    );

    // Allowed residency permits filtering safe metadata paths and strips sensitive/traversal paths
    delete process.env.KB_PROJECT_EXECUTION_RESIDENCY;
    expect(() => assertSenderCloudSyncAllowed('prefer-cloud')).not.toThrow();

    const blocked = [
      'src/index.ts',
      'README.md',
      './docs/overview.md',
      './package.json',
      'package.json ',
      'manifests/foo//manifest.json',
      'manifests/../project.json',
      'manifests/@kb-labs/commit/extra.json',
      'plugins/@kb-labs/commit/manifest.json',
      '.kb/kb.config.local.jsonc',
      '.kb/secrets.json',
      'apps/web/.kb/cache.json',
      '.git/config',
      '.env',
      '.env.local',
      'services/api/.env.production',
      'certs/server.pem',
      'keys/id.key',
      'keys/bundle.p12',
      'id_rsa',
      '.git-credentials',
      '.npmrc',
      '.netrc',
      '../outside.json',
      'src/../../etc/passwd',
      '/etc/hosts',
      'C:\\Windows\\System32\\config',
      'manifests\\commit\\manifest.json',
      'package.json\0',
      '',
    ];
    for (const badPath of blocked) {
      expect(isAllowedSenderCloudMetadataPath(badPath), badPath).toBe(false);
    }

    const allowed = [
      'project.json',
      'package.json',
      'manifests/@kb-labs/commit/manifest.json',
      'manifests/custom-plugin/manifest.json',
      'plugins/foo/dist/manifest.json',
      'plugins/@kb-labs/commit/dist/manifest.json',
    ];
    for (const goodPath of allowed) {
      expect(isAllowedSenderCloudMetadataPath(goodPath), goodPath).toBe(true);
    }

    expect(filterSenderCloudMetadataPaths([...blocked, ...allowed], 'prefer-cloud')).toEqual(allowed);
  });

  // case: S-425.1
  it('syncProjectMetadata blocks local-only with zero fetches and strips non-allowlisted entries sender-side', async () => {
    const localPlatform = new KBPlatform({
      endpoint: 'https://cloud.kb-labs.example',
      apiKey: 'secret-token',
      executionResidency: 'local-only',
    });

    await expect(
      localPlatform.syncProjectMetadata('proj-local', { 'project.json': { name: 'local' } }),
    ).rejects.toThrow('Cloud sync refused: project execution residency is locked to local-only.');
    expect(fetchSpy).not.toHaveBeenCalled();

    const cloudPlatform = new KBPlatform({
      endpoint: 'https://cloud.kb-labs.example',
      apiKey: 'secret-token',
      executionResidency: 'prefer-cloud',
    });

    const onlyDisallowed = await cloudPlatform.syncProjectMetadata('proj-1', {
      'src/index.ts': 'export const secret = 1;',
      '.kb/kb.config.local.jsonc': '{}',
      '.env': 'TOKEN=abc',
    });
    expect(onlyDisallowed).toEqual({
      syncedPaths: [],
      excludedPaths: ['src/index.ts', '.kb/kb.config.local.jsonc', '.env'],
      response: null,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    const mixed = await cloudPlatform.syncProjectMetadata('proj-1', {
      'project.json': { name: 'alpha' },
      'manifests/@kb-labs/commit/manifest.json': { id: '@kb-labs/commit' },
      'plugins/foo/dist/manifest.json': { id: 'foo' },
      'src/index.ts': 'secret code',
      'README.md': 'internal readme',
      '.kb/kb.config.local.jsonc': '{}',
      '.env': 'SECRET=1',
    });
    expect(mixed.syncedPaths).toEqual([
      'project.json',
      'manifests/@kb-labs/commit/manifest.json',
      'plugins/foo/dist/manifest.json',
    ]);
    expect(mixed.excludedPaths).toEqual([
      'src/index.ts',
      'README.md',
      '.kb/kb.config.local.jsonc',
      '.env',
    ]);
    expect(mixed.response).toEqual({ value: 'ok' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(body).toEqual({
      args: [
        {
          projectId: 'proj-1',
          entries: {
            'project.json': { name: 'alpha' },
            'manifests/@kb-labs/commit/manifest.json': { id: '@kb-labs/commit' },
            'plugins/foo/dist/manifest.json': { id: 'foo' },
          },
        },
      ],
    });
  });

  // case: S-425.1
  it('call("projects", "syncMetadata", ...) blocks local-only and strips non-allowlisted paths and entries before fetch', async () => {
    const loopbackLocalPlatform = new KBPlatform({
      endpoint: 'http://127.0.0.1:4000',
      apiKey: 'secret-token',
      executionResidency: 'local-only',
    });

    await expect(
      loopbackLocalPlatform.call('projects', 'syncMetadata', {
        projectId: 'proj-local',
        paths: ['project.json'],
      }),
    ).rejects.toThrow('Cloud sync refused: project execution residency is locked to local-only.');
    expect(fetchSpy).not.toHaveBeenCalled();

    process.env.KB_PROJECT_EXECUTION_RESIDENCY = 'local-only';
    const overriddenPlatform = new KBPlatform({
      endpoint: 'https://cloud.kb-labs.example',
      apiKey: 'secret-token',
      executionResidency: 'prefer-cloud',
    });
    await expect(
      overriddenPlatform.call('projects', 'syncMetadata', {
        projectId: 'proj-1',
        entries: { 'package.json': '{}' },
      }),
    ).rejects.toThrow('Cloud sync refused: project execution residency is locked to local-only.');
    expect(fetchSpy).not.toHaveBeenCalled();

    delete process.env.KB_PROJECT_EXECUTION_RESIDENCY;
    const cloudPlatform = new KBPlatform({
      endpoint: 'https://cloud.kb-labs.example',
      apiKey: 'secret-token',
      executionResidency: 'prefer-cloud',
    });

    await cloudPlatform.call('projects', 'syncMetadata', {
      projectId: 'proj-1',
      paths: ['package.json', 'src/index.ts', '.kb/kb.config.local.jsonc', 'plugins/foo/dist/manifest.json'],
      entries: {
        'project.json': { name: 'alpha' },
        'README.md': 'nope',
        '.env': 'SECRET=1',
      },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(body).toEqual({
      args: [
        {
          projectId: 'proj-1',
          paths: ['package.json', 'plugins/foo/dist/manifest.json'],
          entries: {
            'project.json': { name: 'alpha' },
          },
        },
      ],
    });

    // Fail-closed validation: extra positional args, non-object payload, missing projectId,
    // unknown properties, and non-string path entries must all throw BEFORE fetch.
    fetchSpy.mockClear();
    await expect(
      cloudPlatform.call('projects', 'syncMetadata', { projectId: 'proj-1', paths: ['package.json'] }, 'extra-arg'),
    ).rejects.toThrow(/exactly one payload object argument/i);
    await expect(
      cloudPlatform.call('projects', 'syncMetadata', 'not-an-object'),
    ).rejects.toThrow(/plain object/i);
    await expect(
      cloudPlatform.call('projects', 'syncMetadata', { projectId: 'proj-1', entries: {}, leakedBlob: 'secret' }),
    ).rejects.toThrow(/Unsupported projects\.syncMetadata field "leakedBlob"/i);
    await expect(
      cloudPlatform.call('projects', 'syncMetadata', { paths: ['package.json'] }),
    ).rejects.toThrow(/projectId/i);
    await expect(
      cloudPlatform.call('projects', 'syncMetadata', { projectId: 'proj-1', paths: ['package.json', 123] }),
    ).rejects.toThrow(/array of strings/i);
    await expect(
      cloudPlatform.call('projects', 'syncMetadata', { projectId: 'proj-1' }),
    ).rejects.toThrow(/at least one of/i);
    class CustomPayload {
      projectId = 'proj-1';
      paths = ['package.json'];
    }
    await expect(
      cloudPlatform.call('projects', 'syncMetadata', new CustomPayload()),
    ).rejects.toThrow(/plain object/i);
    await expect(
      cloudPlatform.call('projects', 'syncMetadata', { projectId: 'proj-1', entries: new Date() }),
    ).rejects.toThrow(/plain object/i);
    await expect(
      cloudPlatform.call('projects', 'syncMetadata', new Date()),
    ).rejects.toThrow(/plain object/i);
    await expect(
      cloudPlatform.call('projects', 'syncMetadata', new Map([['projectId', 'proj-1']])),
    ).rejects.toThrow(/plain object/i);
    await expect(
      cloudPlatform.call('projects', 'syncMetadata', { projectId: 'proj-1', entries: /re/ }),
    ).rejects.toThrow(/plain object/i);
    const sym = Symbol('hidden');
    await expect(
      cloudPlatform.call('projects', 'syncMetadata', { projectId: 'proj-1', paths: ['package.json'], [sym]: 'leak' }),
    ).rejects.toThrow(/plain object/i);
    await expect(
      cloudPlatform.call('projects', 'syncMetadata', { projectId: 'proj-1', entries: { 'project.json': {}, [sym]: 'leak' } }),
    ).rejects.toThrow(/plain object/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Null-prototype plain objects are accepted and sanitized into fresh plain objects.
    const nullProtoPayload = Object.create(null) as { projectId: string; paths: string[]; entries: Record<string, unknown> };
    nullProtoPayload.projectId = 'proj-null';
    nullProtoPayload.paths = ['package.json', '.kb/secrets.json'];
    const nullProtoEntries = Object.create(null) as Record<string, unknown>;
    nullProtoEntries['project.json'] = { ok: true };
    nullProtoEntries['.kb/local.jsonc'] = { secret: true };
    nullProtoPayload.entries = nullProtoEntries;
    await cloudPlatform.call('projects', 'syncMetadata', nullProtoPayload);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const nullProtoBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(nullProtoBody).toEqual({
      args: [
        {
          projectId: 'proj-null',
          paths: ['package.json'],
          entries: { 'project.json': { ok: true } },
        },
      ],
    });
  });
});
