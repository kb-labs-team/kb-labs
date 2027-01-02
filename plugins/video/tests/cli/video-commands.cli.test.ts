import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryDocumentDatabase, mockCLIInput } from '@kb-labs/sdk/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  VIDEO_PLUGIN_ID,
  VIDEO_PROJECT_SCHEMA,
  VIDEO_SURFACE_ID,
  VIDEO_SURFACE_PROPS_VERSION,
  type ComputedTimeline,
  type ExportRecord,
  type FrameLintReport,
  type Pin4D,
  type ReelProject,
} from '../../src/contracts/index.js';
import { createReelPin, resolveVideoScope } from '../../src/core/index.js';
import assetsImportCommand from '../../src/cli/commands/assets-import.js';
import audioSetCommand from '../../src/cli/commands/audio-set.js';
import framesLintCommand from '../../src/cli/commands/frames-lint.js';
import pinInspectCommand from '../../src/cli/commands/pin-inspect.js';
import previewOpenCommand from '../../src/cli/commands/preview-open.js';
import projectCreateCommand from '../../src/cli/commands/project-create.js';
import projectGetCommand from '../../src/cli/commands/project-get.js';
import projectListCommand from '../../src/cli/commands/project-list.js';
import renderStartCommand from '../../src/cli/commands/render-start.js';
import revisionRollbackCommand from '../../src/cli/commands/revision-rollback.js';
import scriptUpdateCommand from '../../src/cli/commands/script-update.js';
import storyboardPatchCommand from '../../src/cli/commands/storyboard-patch.js';
import manifest from '../../src/manifest.js';
import {
  SAMPLE_PNG_BUFFER,
  buildCaller,
  createVideoCliContext,
  startAgentReelProtocolDouble,
  validateVideoSurfaceGuard,
} from '../helpers/video-test-helpers.js';

interface SurfaceCommandEnvelope<T> {
  result: T;
  meta: {
    kbSurface: Record<string, unknown>;
  };
}

let cwd: string;
const savedEnv: { url?: string; token?: string } = {};

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'kb-video-cli-test-'));
  savedEnv.url = process.env.AGENT_REEL_URL;
  savedEnv.token = process.env.AGENT_REEL_TOKEN;
});

afterEach(() => {
  if (savedEnv.url === undefined) {
    delete process.env.AGENT_REEL_URL;
  } else {
    process.env.AGENT_REEL_URL = savedEnv.url;
  }
  if (savedEnv.token === undefined) {
    delete process.env.AGENT_REEL_TOKEN;
  } else {
    process.env.AGENT_REEL_TOKEN = savedEnv.token;
  }
  rmSync(cwd, { recursive: true, force: true });
});

describe('@kb-labs/video V3 CLI & MCP commands', () => {
  // case: S-499.1
  it('creates, lists, and gets declarative release reels, and rejects raw HTML or unknown scene templates', async () => {
    const db = new InMemoryDocumentDatabase();
    const { ctx } = createVideoCliContext({ cwd, db });

    const created = (await projectCreateCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'release-1-0-teaser',
          title: 'KB Labs 1.0',
          brief: '1-Click MCP Connect',
          json: true,
        },
      }),
    )) as SurfaceCommandEnvelope<{
      reel: ReelProject;
      timeline: ComputedTimeline;
      lint: FrameLintReport;
      srt: string;
    }>;

    expect(created.result.reel.schema).toBe(VIDEO_PROJECT_SCHEMA);
    expect(created.result.reel.revision).toBe(1);
    expect(created.result.reel.scenes.map((s) => s.template)).toEqual([
      'title-hook',
      'browser-spotlight',
      'terminal-typing',
      'outro-cta',
    ]);
    expect(created.result.reel.audio.bgm.preset).toBe('obsidian-pulse');
    expect(created.result.timeline.totalDurationMs).toBeGreaterThan(10_000);
    expect(created.result.srt).toContain('-->');

    // Duplicate slug -> 409 KB_VIDEO_ALREADY_EXISTS
    const dup = await projectCreateCommand.execute(
      ctx,
      mockCLIInput({
        flags: { id: 'release-1-0-teaser', title: 'Duplicate', json: true },
      }),
    );
    expect(dup).toMatchObject({
      ok: false,
      error: { code: 'VIDEO_ALREADY_EXISTS' },
    });

    const listed = (await projectListCommand.execute(
      ctx,
      mockCLIInput({ flags: { json: true } }),
    )) as { reels: Array<ReelProject & { summary: { sceneCount: number } }>; count: number };
    expect(listed.count).toBe(1);
    expect(listed.reels[0]?.id).toBe('release-1-0-teaser');
    expect(listed.reels[0]?.summary.sceneCount).toBe(4);

    const detail = (await projectGetCommand.execute(
      ctx,
      mockCLIInput({ flags: { id: 'release-1-0-teaser', json: true } }),
    )) as { reel: ReelProject; revisions: number[]; timeline: ComputedTimeline; srt: string };
    expect(detail.reel.id).toBe('release-1-0-teaser');
    expect(detail.revisions).toEqual([1]);

    // Raw HTML injection or unknown scene template rejected with KB_RUNTIME_INPUT_INVALID
    const rawHtmlScene = await storyboardPatchCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'release-1-0-teaser',
          'scene-json': JSON.stringify({
            id: 's-evil',
            title: 'Raw HTML',
            template: 'raw-html',
            props: { html: '<script>alert(1)</script>' },
          }),
          json: true,
        },
      }),
    );
    expect(rawHtmlScene).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });

    const extraHtmlProp = await storyboardPatchCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'release-1-0-teaser',
          'scene-json': JSON.stringify({
            id: 's1-hook',
            title: 'Hook',
            template: 'title-hook',
            props: { headline: 'Valid', rawHtml: '<div>forbidden</div>' },
          }),
          json: true,
        },
      }),
    );
    expect(extraHtmlProp).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
  });

  // case: S-499.2
  it('cascades script & storyboard timings, enforces expected-revision conflicts, runs frames lint, configures audio, and rolls back revisions', async () => {
    const db = new InMemoryDocumentDatabase();
    const { ctx } = createVideoCliContext({ cwd, db });

    const initial = (await projectCreateCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'release-1-0-teaser',
          title: 'KB Labs 1.0',
          brief: '1-Click MCP Connect',
          json: true,
        },
      }),
    )) as SurfaceCommandEnvelope<{ reel: ReelProject; timeline: ComputedTimeline }>;
    const initialS3Start = initial.result.timeline.scenes[2]!.startMs;

    // Update Scene 2 with longer script copy so Scene 2 auto-duration expands and Scene 3..4 cascade
    const updatedScript = (await scriptUpdateCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'release-1-0-teaser',
          'expected-revision': 1,
          'beats-json': JSON.stringify([
            { id: 'beat-1', sceneId: 's1-hook', text: 'KB Labs 1.0 — 1-Click MCP Connect' },
            {
              id: 'beat-2',
              sceneId: 's2-spotlight',
              text: 'Pin any exact visual frame region in sixty frames per second, inspect hit-tested layers, and iterate conversationally with zero render latency across desktop and mobile formats.',
            },
            { id: 'beat-3', sceneId: 's3-cli', text: 'One deterministic command from zero to running stand.' },
            { id: 'beat-4', sceneId: 's4-outro', text: 'Ready to ship across Local and Secured modes.' },
          ]),
          json: true,
        },
      }),
    )) as SurfaceCommandEnvelope<{ reel: ReelProject; timeline: ComputedTimeline; srt: string }>;

    expect(updatedScript.result.reel.revision).toBe(2);
    expect(updatedScript.result.timeline.scenes[2]!.startMs).toBeGreaterThan(initialS3Start);
    expect(updatedScript.result.srt).toContain('inspect hit-tested layers');

    // Stale expected-revision -> KB_VIDEO_REVISION_CONFLICT with stringified details.currentRevision
    const conflict = await storyboardPatchCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'release-1-0-teaser',
          'expected-revision': 1,
          title: 'Stale write',
          json: true,
        },
      }),
    );
    expect(conflict).toMatchObject({
      ok: false,
      error: {
        code: 'VIDEO_REVISION_CONFLICT',
        details: { currentRevision: '2' },
      },
    });

    // Audio configuration
    const audioRes = (await audioSetCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'release-1-0-teaser',
          preset: 'launch-drive',
          'volume-db': -10,
          'ducking-db': -16,
          enabled: true,
          json: true,
        },
      }),
    )) as SurfaceCommandEnvelope<{ reel: ReelProject }>;
    expect(audioRes.result.reel.revision).toBe(3);
    expect(audioRes.result.reel.audio.bgm.preset).toBe('launch-drive');
    expect(audioRes.result.reel.audio.bgm.volumeDb).toBe(-10);
    expect(audioRes.result.reel.audio.bgm.autoDuckingDb).toBe(-16);

    // Patch storyboard with intentional QA defects to verify frames lint CLI
    await storyboardPatchCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'release-1-0-teaser',
          'scene-json': JSON.stringify({
            id: 's2-spotlight',
            title: 'Defective Spotlight',
            template: 'browser-spotlight',
            durationMs: 1400,
            caption:
              'Ultra dense voiceover line cramming far too many words into a tiny 1.4 second scene so reading speed spikes well past 225 words per minute.',
            props: {
              assetId: 'missing-hero-shot',
              windowTitle: 'KB Labs Studio',
              focusRect: { x: 0.02, y: 0.15, w: 0.65, h: 0.55 },
              calloutTitle: 'Collision_With_SuperLongUnbreakableIdentifierTokenThatOverflowsNarrowCalloutBox_1234567890',
              calloutPlacement: 'left',
            },
          }),
          json: true,
        },
      }),
    );

    const lintRes = (await framesLintCommand.execute(
      ctx,
      mockCLIInput({ flags: { id: 'release-1-0-teaser', json: true } }),
    )) as { lint: FrameLintReport };
    const codes = new Set(lintRes.lint.findings.map((f) => f.code));
    expect(codes.has('MISSING_ASSET')).toBe(true);
    expect(codes.has('FOCAL_COLLISION')).toBe(true);
    expect(codes.has('PACE_TOO_FAST')).toBe(true);
    expect(codes.has('TEXT_OVERFLOW')).toBe(true);

    // Prior revision #1 remains immutable
    const rev1 = (await projectGetCommand.execute(
      ctx,
      mockCLIInput({ flags: { id: 'release-1-0-teaser', revision: 1, json: true } }),
    )) as { reel: ReelProject; timeline: ComputedTimeline };
    expect(rev1.reel.revision).toBe(1);
    expect(rev1.timeline.scenes[2]!.startMs).toBe(initialS3Start);

    // Rollback to revision #1
    const rolledBack = (await revisionRollbackCommand.execute(
      ctx,
      mockCLIInput({
        flags: { id: 'release-1-0-teaser', 'target-revision': 1, json: true },
      }),
    )) as SurfaceCommandEnvelope<{ reel: ReelProject; timeline: ComputedTimeline }>;
    expect(rolledBack.result.reel.revision).toBe(5);
    expect(rolledBack.result.timeline.scenes[2]!.startMs).toBe(initialS3Start);
    expect(rolledBack.result.reel.audio.bgm.preset).toBe('obsidian-pulse');
  });

  // case: S-499.3
  it('emits bounded _meta.kbSurface descriptors on preview-open and mutating commands satisfying surface-guard bounds (<64KB, depth<=8)', async () => {
    const db = new InMemoryDocumentDatabase();
    const { ctx } = createVideoCliContext({ cwd, db });

    const created = (await projectCreateCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'release-1-0-teaser',
          title: 'KB Labs 1.0',
          brief: '1-Click MCP Connect',
          json: true,
        },
      }),
    )) as SurfaceCommandEnvelope<{ reel: ReelProject }>;

    const preview = (await previewOpenCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'release-1-0-teaser',
          scene: 's2-spotlight',
          aspect: '9:16',
          placement: 'inline',
          json: true,
        },
      }),
    )) as SurfaceCommandEnvelope<{ surface: Record<string, unknown> }>;

    const patched = (await storyboardPatchCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'release-1-0-teaser',
          theme: 'paper',
          json: true,
        },
      }),
    )) as SurfaceCommandEnvelope<{ reel: ReelProject }>;

    const scripted = (await scriptUpdateCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'release-1-0-teaser',
          'beats-json': JSON.stringify([
            { id: 'b1', sceneId: 's1-hook', text: 'Updated hook beat' },
          ]),
          json: true,
        },
      }),
    )) as SurfaceCommandEnvelope<{ reel: ReelProject }>;

    for (const envelope of [created, preview, patched, scripted]) {
      const surface = envelope.meta.kbSurface;
      const check = validateVideoSurfaceGuard(surface);
      expect(check).toMatchObject({ valid: true });
      expect(check.byteLength).toBeLessThan(1024);
      expect(check.depth).toBeLessThanOrEqual(3);
      expect(surface).toMatchObject({
        schema: 'kb.studio-surface/1',
        instanceId: 'video-reel:release-1-0-teaser',
        provider: 'plugin',
        ownerId: VIDEO_PLUGIN_ID,
        surfaceId: VIDEO_SURFACE_ID,
        propsVersion: VIDEO_SURFACE_PROPS_VERSION,
        fallback: {
          destination: '/p/video?reel=release-1-0-teaser',
        },
      });
    }

    expect(preview.meta.kbSurface.props).toMatchObject({
      reelId: 'release-1-0-teaser',
      revision: 1,
      focusSceneId: 's2-spotlight',
      aspect: '9:16',
    });
    expect(typeof (preview.meta.kbSurface.props as { focusTimeMs?: number }).focusTimeMs).toBe(
      'number',
    );
    expect(patched.meta.kbSurface.props).toMatchObject({
      reelId: 'release-1-0-teaser',
      revision: 2,
      prevRevision: 1,
    });
  });

  // case: S-499.4
  it('inspects 4D visual pins via video pin inspect CLI command', async () => {
    const db = new InMemoryDocumentDatabase();
    const { ctx } = createVideoCliContext({ cwd, db });

    await projectCreateCommand.execute(
      ctx,
      mockCLIInput({
        flags: { id: 'release-1-0-teaser', title: 'KB Labs 1.0', json: true },
      }),
    );

    const scope = resolveVideoScope({
      tenantId: 'local',
      projectId: 'default',
      cwd,
      platform: ctx.platform,
      caller: buildCaller({ tenantId: 'local', projectId: 'default', permissions: ['*'] }),
      mode: 'local',
    } as unknown as Parameters<typeof resolveVideoScope>[0]);
    const { pin } = await createReelPin(scope, 'release-1-0-teaser', {
      timeMs: 5000,
      aspect: '16:9',
      rect: { x: 0.65, y: 0.25, w: 0.24, h: 0.25 },
      note: 'Make callout badge punchier',
    });

    const inspected = (await pinInspectCommand.execute(
      ctx,
      mockCLIInput({
        flags: { id: 'release-1-0-teaser', 'pin-id': pin.id, json: true },
      }),
    )) as { pin: Pin4D; scene?: { id: string } };

    expect(inspected.pin.id).toBe(pin.id);
    expect(inspected.pin.sceneId).toBe('s2-spotlight');
    expect(inspected.pin.hitLayers[0]?.id).toBe('s2-spotlight:callout');
    expect(inspected.pin.draftToken).toContain(`@video-pin(${pin.id}`);
    expect(inspected.scene?.id).toBe('s2-spotlight');
  });

  // case: S-499.5
  it('imports magic-verified assets via CLI and blocks .env LFI in local mode and all file paths in secured mode', async () => {
    const db = new InMemoryDocumentDatabase();
    const { ctx: localCtx } = createVideoCliContext({ cwd, db, mode: 'local' });

    await projectCreateCommand.execute(
      localCtx,
      mockCLIInput({
        flags: { id: 'release-1-0-teaser', title: 'KB Labs 1.0', json: true },
      }),
    );

    // Valid base64 PNG with AgentDesk focusRect
    const importedBase64 = (await assetsImportCommand.execute(
      localCtx,
      mockCLIInput({
        flags: {
          id: 'release-1-0-teaser',
          'asset-id': 'hero-shot',
          label: 'Studio Hero',
          base64: SAMPLE_PNG_BUFFER.toString('base64'),
          'focus-rect': JSON.stringify({ x: 0.12, y: 0.24, w: 0.64, h: 0.36 }),
          json: true,
        },
      }),
    )) as SurfaceCommandEnvelope<{ asset: { id: string; mimeType: string; sha256: string; focusRect?: { x: number } } }>;
    expect(importedBase64.result.asset.id).toBe('hero-shot');
    expect(importedBase64.result.asset.mimeType).toBe('image/png');
    expect(importedBase64.result.asset.focusRect?.x).toBe(0.12);

    // Local .env path blocked with KB_AUTH_FORBIDDEN even if bytes contain PNG magic header
    const envPath = join(cwd, '.env');
    writeFileSync(envPath, SAMPLE_PNG_BUFFER);
    const blockedEnv = await assetsImportCommand.execute(
      localCtx,
      mockCLIInput({
        flags: {
          id: 'release-1-0-teaser',
          label: 'Dotenv',
          file: '.env',
          json: true,
        },
      }),
    );
    expect(blockedEnv).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_FORBIDDEN' },
    });

    // Secured mode blocks any localFilePath even for valid PNG inside cwd
    const validFile = join(cwd, 'capture.png');
    writeFileSync(validFile, SAMPLE_PNG_BUFFER);
    const { ctx: securedCtx } = createVideoCliContext({
      cwd,
      db,
      mode: 'secured',
      tenantId: 'tenant-alpha',
      projectId: 'proj-alpha',
      caller: buildCaller({
        tenantId: 'tenant-alpha',
        projectId: 'proj-alpha',
        permissions: ['access', 'write'],
      }),
    });
    await projectCreateCommand.execute(
      securedCtx,
      mockCLIInput({
        flags: { id: 'secured-reel', title: 'Secured Reel', json: true },
      }),
    );
    const blockedSecuredPath = await assetsImportCommand.execute(
      securedCtx,
      mockCLIInput({
        flags: {
          id: 'secured-reel',
          label: 'Server Path',
          file: validFile,
          json: true,
        },
      }),
    );
    expect(blockedSecuredPath).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_FORBIDDEN' },
    });
  });

  // case: S-499.6
  it('handles offline engine degradation and online segment-cached MP4 export via video render start CLI', async () => {
    const db = new InMemoryDocumentDatabase();
    const { ctx } = createVideoCliContext({ cwd, db });

    await projectCreateCommand.execute(
      ctx,
      mockCLIInput({
        flags: { id: 'release-1-0-teaser', title: 'KB Labs 1.0', json: true },
      }),
    );

    // Offline engine -> KB_VIDEO_ENGINE_UNAVAILABLE
    process.env.AGENT_REEL_URL = 'http://127.0.0.1:59997';
    process.env.AGENT_REEL_TOKEN = 'offline-token';
    const offline = await renderStartCommand.execute(
      ctx,
      mockCLIInput({ flags: { id: 'release-1-0-teaser', json: true } }),
    );
    expect(offline).toMatchObject({
      ok: false,
      error: { code: 'VIDEO_ENGINE_UNAVAILABLE' },
    });

    // Online ephemeral protocol double -> ready export + cachedSegments >= 1 after single-scene edit
    const engine = await startAgentReelProtocolDouble();
    try {
      process.env.AGENT_REEL_URL = engine.baseUrl;
      process.env.AGENT_REEL_TOKEN = engine.token;

      const firstExport = (await renderStartCommand.execute(
        ctx,
        mockCLIInput({
          flags: { id: 'release-1-0-teaser', aspect: '16:9', fps: 60, wait: true, json: true },
        }),
      )) as { export: ExportRecord; srt: string };
      expect(firstExport.export.status).toBe('ready');
      expect(firstExport.export.cachedSegments).toBe(0);
      expect(firstExport.export.totalSegments).toBe(4);
      expect(firstExport.srt).toContain('-->');

      // Patch only s1-hook -> 3 of 4 segments reused from segment cache
      await storyboardPatchCommand.execute(
        ctx,
        mockCLIInput({
          flags: {
            id: 'release-1-0-teaser',
            'scene-json': JSON.stringify({
              id: 's1-hook',
              title: 'Updated Hook',
              template: 'title-hook',
              props: { badge: 'V1.1', headline: 'KB Labs 1.1' },
            }),
            json: true,
          },
        }),
      );

      const secondExport = (await renderStartCommand.execute(
        ctx,
        mockCLIInput({
          flags: { id: 'release-1-0-teaser', aspect: '16:9', fps: 60, wait: true, json: true },
        }),
      )) as { export: ExportRecord };
      expect(secondExport.export.status).toBe('ready');
      expect(secondExport.export.cachedSegments).toBe(3);
    } finally {
      await engine.close();
    }
  });

  // case: S-499.7
  it('enforces viewer vs developer RBAC and tenant/project isolation on CLI/MCP commands in secured mode', async () => {
    const db = new InMemoryDocumentDatabase();
    const viewerCtx = createVideoCliContext({
      cwd,
      db,
      mode: 'secured',
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      caller: buildCaller({
        tenantId: 'tenant-a',
        projectId: 'proj-a',
        permissions: ['access'],
      }),
    }).ctx;
    const devCtxA = createVideoCliContext({
      cwd,
      db,
      mode: 'secured',
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      caller: buildCaller({
        tenantId: 'tenant-a',
        projectId: 'proj-a',
        permissions: ['access', 'write'],
      }),
    }).ctx;
    const devCtxB = createVideoCliContext({
      cwd,
      db,
      mode: 'secured',
      tenantId: 'tenant-a',
      projectId: 'proj-b',
      caller: buildCaller({
        tenantId: 'tenant-a',
        projectId: 'proj-b',
        permissions: ['access', 'write'],
      }),
    }).ctx;

    // Viewer cannot mutate
    const viewerCreate = await projectCreateCommand.execute(
      viewerCtx,
      mockCLIInput({ flags: { id: 'reel-a', title: 'Reel A', json: true } }),
    );
    expect(viewerCreate).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_FORBIDDEN' },
    });

    // Developer in proj-a creates reel-a
    const created = (await projectCreateCommand.execute(
      devCtxA,
      mockCLIInput({ flags: { id: 'reel-a', title: 'Reel A', json: true } }),
    )) as SurfaceCommandEnvelope<{ reel: ReelProject }>;
    expect(created.result.reel.id).toBe('reel-a');

    // Wildcard '*' owner grant must succeed without calling hasPermission('*')
    const ownerCtxA = createVideoCliContext({
      cwd,
      db,
      mode: 'secured',
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      caller: buildCaller({
        tenantId: 'tenant-a',
        projectId: 'proj-a',
        permissions: ['*'],
      }),
    }).ctx;
    const ownerGet = (await projectGetCommand.execute(
      ownerCtxA,
      mockCLIInput({ flags: { id: 'reel-a', json: true } }),
    )) as { reel: ReelProject };
    expect(ownerGet.reel.id).toBe('reel-a');

    // Viewer in proj-a can read & open preview surface
    const preview = (await previewOpenCommand.execute(
      viewerCtx,
      mockCLIInput({ flags: { id: 'reel-a', json: true } }),
    )) as SurfaceCommandEnvelope<{ reel: ReelProject }>;
    expect(preview.result.reel.id).toBe('reel-a');

    // Developer in proj-b gets 404 for proj-a's reel-a
    const crossProjectGet = await projectGetCommand.execute(
      devCtxB,
      mockCLIInput({ flags: { id: 'reel-a', json: true } }),
    );
    expect(crossProjectGet).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_RESOURCE_NOT_FOUND' },
    });
  });

  // case: S-499.2
  it('accepts camelCase MCP flag names across storyboard, script, audio, preview, and rollback commands', async () => {
    const db = new InMemoryDocumentDatabase();
    const { ctx } = createVideoCliContext({ cwd, db });

    await projectCreateCommand.execute(
      ctx,
      mockCLIInput({ flags: { id: 'mcp-camel', title: 'MCP Camel', json: true } }),
    );

    const patched = (await storyboardPatchCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'mcp-camel',
          expectedRevision: 1,
          sceneJson: JSON.stringify({
            id: 's3-cli',
            title: 'CLI Verification',
            template: 'terminal-typing',
            props: {
              title: 'Terminal — zsh',
              promptSymbol: '$',
              command: 'npx kb-create@latest',
              outputLines: ['✓ Ready'],
              highlightLine: 0,
            },
          }),
          json: true,
        },
      }),
    )) as SurfaceCommandEnvelope<{ reel: ReelProject }>;
    expect(patched.result.reel.revision).toBe(2);

    const audioRes = (await audioSetCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'mcp-camel',
          preset: 'obsidian-pulse',
          volumeDb: -8,
          duckingDb: -12,
          enabled: true,
          json: true,
        },
      }),
    )) as SurfaceCommandEnvelope<{ reel: ReelProject }>;
    expect(audioRes.result.reel.audio.bgm.autoDuckingDb).toBe(-12);

    const scriptRes = (await scriptUpdateCommand.execute(
      ctx,
      mockCLIInput({
        flags: {
          id: 'mcp-camel',
          expectedRevision: audioRes.result.reel.revision,
          syncCaptions: true,
          beatsJson: JSON.stringify([
            { id: 'beat-1', sceneId: 's1-hook', text: 'KB Labs 1.0 launch' },
          ]),
          json: true,
        },
      }),
    )) as SurfaceCommandEnvelope<{ reel: ReelProject }>;
    expect(scriptRes.result.reel.revision).toBe(audioRes.result.reel.revision + 1);

    const previewRes = (await previewOpenCommand.execute(
      ctx,
      mockCLIInput({
        flags: { id: 'mcp-camel', timeMs: 1200, aspect: '9:16', json: true },
      }),
    )) as SurfaceCommandEnvelope<{ reel: ReelProject }>;
    expect(previewRes.meta.kbSurface.props).toMatchObject({
      reelId: 'mcp-camel',
      focusTimeMs: 1200,
      aspect: '9:16',
    });

    const rolledBack = (await revisionRollbackCommand.execute(
      ctx,
      mockCLIInput({
        flags: { id: 'mcp-camel', targetRevision: 1, json: true },
      }),
    )) as SurfaceCommandEnvelope<{ reel: ReelProject }>;
    expect(rolledBack.result.reel.revision).toBe(scriptRes.result.reel.revision + 1);
  });

  // case: S-499.1
  it('declares strictly kebab-case CLI flags across all 12 manifest commands (cli-schema compliance)', () => {
    const commands = manifest.cli?.commands ?? [];
    expect(commands).toHaveLength(12);
    for (const cmd of commands) {
      const flags = cmd.flags ?? {};
      for (const flagName of Object.keys(flags)) {
        expect(
          /^[a-z0-9-]+$/.test(flagName),
          `Invalid manifest flag "${flagName}" on command "${cmd.path}"`,
        ).toBe(true);
      }
    }
  });
});
