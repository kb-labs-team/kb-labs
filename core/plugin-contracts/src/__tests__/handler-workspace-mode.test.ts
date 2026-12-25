import { describe, expect, it } from 'vitest';
import {
  CliCommandDeclSchema,
  getHandlerPath,
  getHandlerPermissions,
  getHandlerWorkspaceMode,
  validateManifest,
  type ManifestV3,
} from '../index.js';

function createBaseManifest(overrides: Partial<ManifestV3> = {}): ManifestV3 {
  return {
    schema: 'kb.plugin/3',
    id: '@kb-labs/sample',
    version: '1.0.0',
    permissions: {
      fs: { read: ['.'], write: ['**/*'] },
    },
    ...overrides,
  };
}

describe('handler workspace mode contract', () => {
  // case: S-420.1
  it('prefers explicit workspace declaration over plugin-wide permissions across all handler surfaces', () => {
    const manifest = createBaseManifest({
      cli: {
        commands: [
          { path: 'status', describe: 'Status', handler: './dist/cli/status.js', workspace: 'none' },
          { path: 'inspect', describe: 'Inspect', handler: './dist/cli/inspect.js', workspace: 'read' },
          { path: 'apply', describe: 'Apply', handler: './dist/cli/apply.js', workspace: 'write' },
        ],
      },
      rest: {
        routes: [
          { method: 'GET', path: '/history', handler: './dist/rest/history.js', workspace: 'none' },
          { method: 'GET', path: '/diff', handler: './dist/rest/diff.js', workspace: 'read' },
          { method: 'POST', path: '/apply', handler: './dist/rest/apply.js', workspace: 'write' },
        ],
      },
      sse: {
        streams: [
          { path: '/events', handler: './dist/sse/events.js', workspace: 'none' },
        ],
      },
      ws: {
        channels: [
          { path: '/live', handler: './dist/ws/live.js', workspace: 'read' },
        ],
      },
      workflows: {
        handlers: [
          { id: 'sync-meta', handler: './dist/wf/sync-meta.js', workspace: 'none' },
        ],
      },
      webhooks: {
        handlers: [
          { event: 'push', handler: './dist/wh/push.js', auth: { type: 'secret', header: 'x-secret' }, workspace: 'write' },
        ],
      },
      jobs: {
        handlers: [
          { id: 'notify', handler: './dist/jobs/notify.js', workspace: 'none' },
        ],
      },
      cron: {
        schedules: [
          { id: 'nightly-digest', schedule: '0 2 * * *', job: { type: 'notify' }, workspace: 'none' },
        ],
      },
    });

    expect(getHandlerWorkspaceMode(manifest, 'cli', 'status')).toBe('none');
    expect(getHandlerWorkspaceMode(manifest, 'cli', 'inspect')).toBe('read');
    expect(getHandlerWorkspaceMode(manifest, 'cli', 'apply')).toBe('write');
    expect(getHandlerWorkspaceMode(manifest, 'rest', 'GET /history')).toBe('none');
    expect(getHandlerWorkspaceMode(manifest, 'rest', 'GET /diff')).toBe('read');
    expect(getHandlerWorkspaceMode(manifest, 'rest', 'POST /apply')).toBe('write');
    expect(getHandlerWorkspaceMode(manifest, 'rest', '/events')).toBe('none');
    expect(getHandlerWorkspaceMode(manifest, 'ws', '/live')).toBe('read');
    expect(getHandlerWorkspaceMode(manifest, 'workflow', 'sync-meta')).toBe('none');
    expect(getHandlerWorkspaceMode(manifest, 'webhook', 'push')).toBe('write');
    expect(getHandlerWorkspaceMode(manifest, 'cron', 'nightly-digest')).toBe('none');
  });

  // case: S-420.1
  it('derives workspace mode from effective permissions when workspace is omitted', () => {
    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/derived',
      version: '1.0.0',
      rest: {
        routes: [
          { method: 'GET', path: '/meta', handler: './dist/meta.js', permissions: { platform: { database: { kvStore: {} } } } },
          { method: 'GET', path: '/read', handler: './dist/read.js', permissions: { fs: { read: ['src/**'] } } },
          { method: 'POST', path: '/write', handler: './dist/write.js', permissions: { fs: { write: ['out/**'] } } },
          { method: 'POST', path: '/shell', handler: './dist/shell.js', permissions: { shell: { allow: ['git'] } } },
        ],
      },
    };

    expect(getHandlerWorkspaceMode(manifest, 'rest', 'GET /meta')).toBe('none');
    expect(getHandlerWorkspaceMode(manifest, 'rest', 'GET /read')).toBe('read');
    expect(getHandlerWorkspaceMode(manifest, 'rest', 'POST /write')).toBe('write');
    expect(getHandlerWorkspaceMode(manifest, 'rest', 'POST /shell')).toBe('write');
  });

  // case: S-420.1
  it('validates workspace values in validateManifest and CliCommandDeclSchema', () => {
    const validCmd = CliCommandDeclSchema.safeParse({
      path: 'status',
      describe: 'Status',
      handler: './dist/status.js',
      workspace: 'none',
    });
    expect(validCmd.success).toBe(true);

    const invalidCmd = CliCommandDeclSchema.safeParse({
      path: 'status',
      describe: 'Status',
      handler: './dist/status.js',
      workspace: 'cloud',
    });
    expect(invalidCmd.success).toBe(false);

    const invalidManifest = createBaseManifest({
      cli: {
        commands: [
          { path: 'bad-cli', describe: 'Bad', handler: './dist/bad.js', workspace: 'cloud' as never },
        ],
      },
      rest: {
        routes: [
          { method: 'GET', path: '/bad-rest', handler: './dist/bad.js', workspace: 'cloud' as never },
        ],
      },
      sse: {
        streams: [
          { path: '/bad-sse', handler: './dist/bad.js', workspace: 'cloud' as never },
        ],
      },
      ws: {
        channels: [
          { path: '/bad-ws', handler: './dist/bad.js', workspace: 'cloud' as never },
        ],
      },
      workflows: {
        handlers: [
          { id: 'bad-wf', handler: './dist/bad.js', workspace: 'cloud' as never },
        ],
      },
      webhooks: {
        handlers: [
          { event: 'bad-wh', handler: './dist/bad.js', auth: { type: 'secret', header: 'x-s' }, workspace: 'cloud' as never },
        ],
      },
      jobs: {
        handlers: [
          { id: 'bad-job', handler: './dist/bad.js', workspace: 'cloud' as never },
        ],
      },
      cron: {
        schedules: [
          { id: 'bad-cron', schedule: '0 * * * *', job: { type: 'bad-job' }, workspace: 'cloud' as never },
        ],
      },
    });

    const result = validateManifest(invalidManifest);
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(8);
    for (const err of result.errors) {
      expect(err).toContain('workspace');
    }
  });

  // case: S-420.1
  it('resolves handler path, permissions, and workspace mode for job handlers', () => {
    const manifest = createBaseManifest({
      permissions: {
        fs: { read: ['src/**'] },
      },
      jobs: {
        handlers: [
          {
            id: 'export-report',
            handler: './dist/jobs/export-report.js',
            workspace: 'none',
            permissions: { network: { fetch: ['https://example.com'] } },
          },
          {
            id: 'write-artifact',
            handler: './dist/jobs/write-artifact.js',
            permissions: { fs: { write: ['dist/**'] } },
          },
          {
            id: 'inherit-read',
            handler: './dist/jobs/inherit-read.js',
          },
        ],
      },
    });

    expect(getHandlerPath(manifest, 'job', 'export-report')).toBe('./dist/jobs/export-report.js');
    expect(getHandlerPath(manifest, 'job', 'missing')).toBeUndefined();
    expect(getHandlerPermissions(manifest, 'job', 'export-report')).toEqual({
      fs: { read: ['src/**'] },
      network: { fetch: ['https://example.com'] },
    });
    expect(getHandlerWorkspaceMode(manifest, 'job', 'export-report')).toBe('none');
    expect(getHandlerWorkspaceMode(manifest, 'job', 'write-artifact')).toBe('write');
    expect(getHandlerWorkspaceMode(manifest, 'job', 'inherit-read')).toBe('read');
  });
});
