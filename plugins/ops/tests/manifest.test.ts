import { describe, expect, it } from 'vitest';
import { filterTools } from '../../../services/mcp/app/src/mcp/tool-builder.js';
import { manifest } from '../src/manifest.js';

describe('@kb-labs/ops manifest', () => {
  // case: S-378.8
  it('declares V3 manifest with configSection, permissions, CLI/MCP, REST, cron, and Studio v2 surfaces', () => {
    expect(manifest.schema).toBe('kb.plugin/3');
    expect(manifest.id).toBe('@kb-labs/ops');
    expect(manifest.configSection).toBe('ops');
    expect(manifest.platform.requires).toEqual(['documentDatabase']);
    expect(manifest.permissions.shell?.allow).toEqual(expect.arrayContaining(['ssh', 'openssl']));
    expect(manifest.permissions.platform?.database?.document?.owns).toEqual(
      expect.arrayContaining(['snapshots', 'bucket_samples', 'incidents']),
    );
    expect(manifest.permissions.platform?.database?.document?.ddl?.ownCollections).toBe(true);
    expect(manifest.permissions.platform?.notifier?.emit).toBe(true);
    expect(manifest.permissions.platform?.activity?.publish).toBe(true);

    expect(manifest.rest.basePath).toBe('/v1/plugins/ops');
    expect(manifest.rest.routes.map((r) => `${r.method} ${r.path}`)).toEqual(
      expect.arrayContaining([
        'GET /overview',
        'GET /containers',
        'GET /containers/:name/logs',
        'GET /backups',
        'GET /endpoints',
        'GET /history',
        'GET /attention',
        'POST /collect',
      ]),
    );

    expect(manifest.cron.schedules.map((s) => s.id)).toEqual(
      expect.arrayContaining(['ops-fast-collect', 'ops-slow-collect']),
    );
    expect(manifest.studio.version).toBe(2);
    expect(manifest.studio.remoteName).toBe('opsPlugin');
    expect(manifest.studio.panel).toEqual({
      entry: './NavigationPanel',
      attentionEntry: './Attention',
    });
    expect(manifest.studio.pages.map((p) => p.entry)).toEqual([
      './OverviewPage',
      './ContainersPage',
      './BackupsPage',
      './EndpointsPage',
    ]);

    const snapshot: Parameters<typeof filterTools>[0] = {
      manifests: [
        {
          pluginId: manifest.id,
          pluginRoot: '/plugin',
          manifest,
          source: { kind: 'local', path: '/plugin' },
          packageName: manifest.id,
          scope: 'platform',
          origin: 'node_modules',
          manifestPath: '/plugin/dist/manifest.js',
          manifestKind: 'static',
        },
      ],
    };
    const tools = filterTools(snapshot, () => true);
    expect(tools.map((t) => t.commandPath)).toEqual(
      expect.arrayContaining([
        'ops status',
        'ops diagnose',
        'ops collect',
        'ops container list',
        'ops container inspect',
        'ops container logs',
        'ops backup inspect',
        'ops resources breakdown',
        'ops diff',
        'ops history',
      ]),
    );
  });
});
