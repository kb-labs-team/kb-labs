import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginContextV3 } from '@kb-labs/sdk';
import { InMemoryDocumentDatabase, createMockTrace, mockCache, mockLogger } from '@kb-labs/sdk/testing';

export function createRestTestRepo(tempDirs: string[]): string {
  const cwd = mkdtempSync(join(tmpdir(), 'qa-rest-spec-'));
  tempDirs.push(cwd);
  mkdirSync(join(cwd, 'docs/qa/scenarios'), { recursive: true });
  mkdirSync(join(cwd, 'plugins/demo/src'), { recursive: true });
  writeFileSync(
    join(cwd, 'plugins/demo/package.json'),
    JSON.stringify({ name: '@acme/demo', description: 'Demo plugin' }),
  );
  writeFileSync(
    join(cwd, 'plugins/demo/src/manifest.ts'),
    `export const manifest = { id: '@acme/demo', cli: { commands: [{ path: 'demo show' }, { path: 'demo unmapped' }] } };`,
  );
  writeFileSync(
    join(cwd, 'docs/qa/scenarios/S-187.md'),
    [
      '---',
      'id: S-187',
      'title: Demo show contract',
      'persona: developer',
      'area: plugins',
      'priority: P0',
      'status: active',
      'release: true',
      'modes: [local]',
      'surfaces: [cli]',
      'covers:',
      '  - plugin:@acme/demo',
      '  - cli:kb demo show',
      '---',
      '',
      '## Steps',
      '| # | Action | Expected |',
      '|---|---|---|',
      '| S-187.1 | Run `kb demo show` | Prints demo status |',
    ].join('\n'),
  );
  return cwd;
}

export function buildRestTestContext(options: {
  cwd: string;
  db?: InMemoryDocumentDatabase;
  permissions?: string[];
  source?: string;
  headers?: Record<string, string>;
}): PluginContextV3 {
  const permSet = new Set(options.permissions ?? ['*']);
  const hasPermission = (slug: string) =>
    permSet.has('*') || permSet.has(slug) || permSet.has(`plugin:@kb-labs/qa:${slug}`);

  return {
    host: 'rest',
    requestId: 'req-test',
    pluginId: '@kb-labs/qa',
    pluginVersion: '2.0.0',
    projectId: 'prj_rest_test',
    tenantId: 'acme',
    runtimeMode: 'secured',
    cwd: options.cwd,
    caller: {
      authenticated: true,
      principalId: 'user:admin-1',
      principalType: 'user',
      source: options.source ?? 'browser-session',
      userId: 'admin-1',
      tenantId: 'acme',
      projectId: 'prj_rest_test',
      permissions: permSet,
      hasPermission,
      requirePermission(slug: string) {
        if (!hasPermission(slug)) {
          throw Object.assign(new Error(`Forbidden: ${slug}`), {
            statusCode: 403,
            code: 'KB_AUTH_FORBIDDEN',
          });
        }
      },
    },
    trace: createMockTrace(),
    hostContext: {
      host: 'rest',
      method: 'GET',
      path: '/v1/plugins/qa',
      requestId: 'req-test',
      traceId: 'tr-test',
      securedMode: true,
      headers: options.headers ?? { origin: 'http://localhost:3000', 'x-kb-studio-browser': '1' },
    } as PluginContextV3['hostContext'],
    ui: {} as PluginContextV3['ui'],
    platform: {
      logger: mockLogger(),
      cache: mockCache(),
      documentDatabase: options.db ?? new InMemoryDocumentDatabase(),
    } as unknown as PluginContextV3['platform'],
    runtime: {} as PluginContextV3['runtime'],
    api: {} as PluginContextV3['api'],
  };
}
