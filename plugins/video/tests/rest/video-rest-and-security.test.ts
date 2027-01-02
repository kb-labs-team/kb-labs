import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  VIDEO_PLUGIN_ID,
  VIDEO_PROJECT_SCHEMA,
  buildVideoSurfaceDescriptor,
} from '../../src/contracts/index.js';
import { VideoProductError } from '../../src/core/index.js';
import engineStatusHandler from '../../src/rest/handlers/engine-status-handler.js';
import overviewHandler from '../../src/rest/handlers/overview-handler.js';
import reelAssetsHandler from '../../src/rest/handlers/reel-assets-handler.js';
import reelAudioHandler from '../../src/rest/handlers/reel-audio-handler.js';
import reelDeleteHandler from '../../src/rest/handlers/reel-delete-handler.js';
import reelDetailHandler from '../../src/rest/handlers/reel-detail-handler.js';
import reelExportChunkHandler from '../../src/rest/handlers/reel-export-chunk-handler.js';
import reelExportDetailHandler from '../../src/rest/handlers/reel-export-detail-handler.js';
import reelExportStartHandler from '../../src/rest/handlers/reel-export-start-handler.js';
import reelExportsListHandler from '../../src/rest/handlers/reel-exports-list-handler.js';
import reelLintHandler from '../../src/rest/handlers/reel-lint-handler.js';
import reelPinCreateHandler from '../../src/rest/handlers/reel-pin-create-handler.js';
import reelPinInspectHandler from '../../src/rest/handlers/reel-pin-inspect-handler.js';
import reelRollbackHandler from '../../src/rest/handlers/reel-rollback-handler.js';
import reelScriptHandler from '../../src/rest/handlers/reel-script-handler.js';
import reelStoryboardHandler from '../../src/rest/handlers/reel-storyboard-handler.js';
import reelsCreateHandler from '../../src/rest/handlers/reels-create-handler.js';
import reelsListHandler from '../../src/rest/handlers/reels-list-handler.js';
import templatesHandler from '../../src/rest/handlers/templates-handler.js';
import {
  SAMPLE_PNG_BUFFER,
  SAMPLE_WAV_BUFFER,
  VideoTestDocumentDatabase,
  buildCaller,
  createVideoRestContext,
  startAgentReelProtocolDouble,
  validateVideoSurfaceGuard,
} from '../helpers/video-test-helpers.js';

let cwd: string;
let outsideDir: string;
const savedEnv: { url?: string; token?: string } = {};

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'kb-video-rest-ws-'));
  outsideDir = mkdtempSync(join(tmpdir(), 'kb-video-outside-'));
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
  rmSync(outsideDir, { recursive: true, force: true });
});

async function expectRestError(
  fn: () => Promise<unknown>,
  expectedStatus: number,
  expectedCode: string,
): Promise<VideoProductError> {
  try {
    await fn();
    throw new Error(`Expected REST handler to throw ${expectedStatus} ${expectedCode}`);
  } catch (err) {
    expect(err).toBeInstanceOf(VideoProductError);
    const vErr = err as VideoProductError;
    expect(vErr.statusCode).toBe(expectedStatus);
    expect(vErr.code).toBe(expectedCode);
    expect(vErr.hint.length).toBeGreaterThan(0);
    return vErr;
  }
}

describe('@kb-labs/video REST handlers, 4D pins, LFI hardening, engine bridge, and RBAC', () => {
  // case: S-499.1
  it('serves 1-request /overview, creates/lists/details reels over REST, and rejects raw HTML or malformed templates with 400', async () => {
    process.env.AGENT_REEL_URL = 'http://127.0.0.1:59996';
    const db = new VideoTestDocumentDatabase();
    const ctx = createVideoRestContext({ cwd, db, mode: 'local' });

    const templatesRes = await templatesHandler.execute(ctx, {});
    expect(templatesRes.templates).toHaveLength(7);

    const created = await reelsCreateHandler.execute(ctx, {
      body: {
        id: 'release-1-0-teaser',
        title: 'KB Labs 1.0',
        brief: '1-Click MCP Connect',
      },
    });
    expect(created.reel.schema).toBe(VIDEO_PROJECT_SCHEMA);
    expect(created.reel.revision).toBe(1);
    expect(created.reel.scenes).toHaveLength(4);
    expect(created.srt).toContain('KB Labs 1.0');

    const overview = await overviewHandler.execute(ctx, {});
    expect(overview.metrics).toEqual({
      totalReels: 1,
      readyExports: 0,
      lintIssues: expect.any(Number),
    });
    expect(overview.reels[0]).toMatchObject({
      id: 'release-1-0-teaser',
      title: 'KB Labs 1.0',
      summary: {
        sceneCount: 4,
        totalDurationMs: created.timeline.totalDurationMs,
        readyExports: 0,
      },
      exports: [],
    });
    expect(overview.engine.reachable).toBe(false);
    expect(overview.templates).toHaveLength(7);

    const listFiltered = await reelsListHandler.execute(ctx, {
      query: { q: 'mcp', status: 'draft', aspect: '16:9' },
    });
    expect(listFiltered.total).toBe(1);

    const detail = await reelDetailHandler.execute(ctx, {
      params: { id: 'release-1-0-teaser' },
    });
    expect(detail.reel.id).toBe('release-1-0-teaser');
    expect(detail.revisions).toEqual([1]);

    // Reject unknown template / raw HTML payload with 400 KB_RUNTIME_INPUT_INVALID
    await expectRestError(
      () =>
        reelsCreateHandler.execute(ctx, {
          body: {
            id: 'xss-reel',
            title: 'XSS',
            scenes: [
              {
                id: 's1',
                title: 'XSS',
                template: 'custom-iframe',
                props: { html: '<iframe src="javascript:alert(1)"></iframe>' },
              },
            ],
          },
        }),
      400,
      'KB_RUNTIME_INPUT_INVALID',
    );
  });

  // case: S-499.2
  it('handles REST script updates, storyboard patches, 409 revision conflicts, all 5 frame lint codes, audio config, and rollback', async () => {
    const db = new VideoTestDocumentDatabase();
    const ctx = createVideoRestContext({ cwd, db, mode: 'local' });

    const created = await reelsCreateHandler.execute(ctx, {
      body: { id: 'release-1-0-teaser', title: 'KB Labs 1.0', brief: '1-Click MCP Connect' },
    });
    const baseS4Start = created.timeline.scenes[3]!.startMs;

    // Script update cascades downstream timestamps
    const scriptRes = await reelScriptHandler.execute(ctx, {
      params: { id: 'release-1-0-teaser' },
      body: {
        expectedRevision: 1,
        script: [
          { id: 'b1', sceneId: 's1-hook', text: 'KB Labs 1.0' },
          {
            id: 'b2',
            sceneId: 's2-spotlight',
            text: 'Extended narration beat for scene two that automatically expands reading duration and cascades scene three and four timestamps cleanly without manual frame offsets.',
          },
          { id: 'b3', sceneId: 's3-cli', text: 'Deterministic CLI verification.' },
          { id: 'b4', sceneId: 's4-outro', text: 'Ship today.' },
        ],
      },
    });
    expect(scriptRes.reel.revision).toBe(2);
    expect(scriptRes.timeline.scenes[3]!.startMs).toBeGreaterThan(baseS4Start);

    // Stale expectedRevision -> 409 KB_VIDEO_REVISION_CONFLICT
    const conflictErr = await expectRestError(
      () =>
        reelStoryboardHandler.execute(ctx, {
          params: { id: 'release-1-0-teaser' },
          body: { expectedRevision: 1, theme: 'paper' },
        }),
      409,
      'VIDEO_REVISION_CONFLICT',
    );
    expect(conflictErr.details).toEqual({ currentRevision: '2' });

    // Audio configuration over REST
    const audioRes = await reelAudioHandler.execute(ctx, {
      params: { id: 'release-1-0-teaser' },
      body: { preset: 'minimal-grid', volumeDb: -14, autoDuckingDb: -12, voiceoverEnabled: true },
    });
    expect(audioRes.reel.revision).toBe(3);
    expect(audioRes.audio.bgm.preset).toBe('minimal-grid');
    expect(audioRes.audio.voiceoverEnabled).toBe(true);

    // Inject scenes triggering all 5 lint codes: MISSING_ASSET, FOCAL_COLLISION, TEXT_OVERFLOW, SAFE_ZONE_VIOLATION, PACE_TOO_FAST
    await reelStoryboardHandler.execute(ctx, {
      params: { id: 'release-1-0-teaser' },
      body: {
        replaceScenes: [
          {
            id: 's1-collision',
            title: 'Collision & Overflow & Missing Asset & Fast Pace',
            template: 'browser-spotlight',
            durationMs: 1300,
            caption:
              'Thirty plus words crammed into one point three seconds guarantees a reading pace warning well over two hundred twenty five words per minute threshold.',
            props: {
              assetId: 'non-existent-asset',
              windowTitle: 'Studio',
              focusRect: { x: 0.02, y: 0.14, w: 0.68, h: 0.56 },
              calloutTitle: 'SuperLongUnbreakableTokenThatOverflowsCalloutWidth_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789',
              calloutPlacement: 'left',
            },
          },
          {
            id: 's2-safezone',
            title: 'Safe Zone Breach in 9:16',
            template: 'composed-primitives',
            props: {
              heading: 'Stacked Primitives',
              layout: 'stack',
              nodes: [
                { kind: 'card', id: 'n1', title: 'Card 1', body: 'Body 1' },
                { kind: 'card', id: 'n2', title: 'Card 2', body: 'Body 2' },
                { kind: 'card', id: 'n3', title: 'Card 3', body: 'Body 3' },
                { kind: 'card', id: 'n4', title: 'Card 4', body: 'Body 4' },
                { kind: 'card', id: 'n5', title: 'Card 5', body: 'Body 5' },
                { kind: 'card', id: 'n6', title: 'Card 6', body: 'Body 6' },
                { kind: 'card', id: 'n7', title: 'Card 7', body: 'Body 7' },
                { kind: 'card', id: 'n8', title: 'Card 8', body: 'Body 8' },
              ],
            },
          },
        ],
      },
    });

    const lintReport = await reelLintHandler.execute(ctx, {
      params: { id: 'release-1-0-teaser' },
    });
    const findingCodes = new Set(lintReport.lint.findings.map((f) => f.code));
    expect(findingCodes.has('MISSING_ASSET')).toBe(true);
    expect(findingCodes.has('FOCAL_COLLISION')).toBe(true);
    expect(findingCodes.has('TEXT_OVERFLOW')).toBe(true);
    expect(findingCodes.has('SAFE_ZONE_VIOLATION')).toBe(true);
    expect(findingCodes.has('PACE_TOO_FAST')).toBe(true);

    // Rollback to rev #1 restores clean starter 4-scene storyboard
    const rolledBack = await reelRollbackHandler.execute(ctx, {
      params: { id: 'release-1-0-teaser' },
      body: { targetRevision: 1 },
    });
    expect(rolledBack.reel.revision).toBe(5);
    expect(rolledBack.reel.scenes).toHaveLength(4);
    expect(rolledBack.lint.errorCount).toBe(0);
  });

  // case: S-499.3
  it('enforces surface-guard fail-closed rules against oversized, overly deep, forged-owner, and unsafe-URL descriptors', async () => {
    const valid = buildVideoSurfaceDescriptor(
      {
        id: 'release-1-0-teaser',
        title: 'KB Labs 1.0',
        revision: 2,
        defaultAspect: '16:9',
      },
      { prevRevision: 1, focusSceneId: 's2-spotlight', focusTimeMs: 4100 },
    );
    expect(validateVideoSurfaceGuard(valid)).toMatchObject({ valid: true });

    // Forged ownerId rejected
    expect(
      validateVideoSurfaceGuard({ ...valid, ownerId: '@evil/spoof' }).valid,
    ).toBe(false);

    // javascript: fallback destination rejected
    expect(
      validateVideoSurfaceGuard({
        ...valid,
        fallback: { title: 'T', summary: 'S', destination: 'javascript:alert(1)' },
      }).valid,
    ).toBe(false);

    // Path traversal fallback destination rejected
    expect(
      validateVideoSurfaceGuard({
        ...valid,
        fallback: { title: 'T', summary: 'S', destination: '/p/video/../../etc/passwd' },
      }).valid,
    ).toBe(false);

    // > 64 KB payload rejected
    expect(
      validateVideoSurfaceGuard({
        ...valid,
        props: { reelId: 'x', huge: 'a'.repeat(70_000) },
      }),
    ).toMatchObject({ valid: false, reason: 'bytes-exceeded' });

    // > 8 depth rejected
    let deepNode: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 10; i += 1) {
      deepNode = { child: deepNode };
    }
    expect(
      validateVideoSurfaceGuard({ ...valid, props: deepNode }),
    ).toMatchObject({ valid: false, reason: 'depth-exceeded' });
  });

  // case: S-499.4
  it('creates and inspects 4D visual pins across 16:9 and 9:16 with accurate foreground layer hit-testing', async () => {
    const db = new VideoTestDocumentDatabase();
    const ctx = createVideoRestContext({ cwd, db, mode: 'local' });

    const created = await reelsCreateHandler.execute(ctx, {
      body: { id: 'release-1-0-teaser', title: 'KB Labs 1.0', brief: '1-Click MCP Connect' },
    });
    const s2Timing = created.timeline.scenes.find((s) => s.sceneId === 's2-spotlight')!;
    const sampleTimeMs = s2Timing.startMs + 1500;

    // 16:9 callout bounds in browser-spotlight: { x: 0.63, y: 0.20, w: 0.30, h: 0.38 }
    const pin16x9 = await reelPinCreateHandler.execute(ctx, {
      params: { id: 'release-1-0-teaser' },
      body: {
        timeMs: sampleTimeMs,
        rangeEndMs: sampleTimeMs + 900,
        aspect: '16:9',
        rect: { x: 0.65, y: 0.24, w: 0.25, h: 0.26 },
        note: 'Tighten callout copy',
      },
    });
    expect(pin16x9.reel.revision).toBe(1); // Pinning never mutates storyboard revision
    expect(pin16x9.pin.sceneId).toBe('s2-spotlight');
    expect(pin16x9.pin.hitLayers[0]?.id).toBe('s2-spotlight:callout');
    expect(pin16x9.pin.draftToken).toContain('@video-pin(');
    expect(pin16x9.pin.draftToken).toContain('hit=s2-spotlight:callout');

    // 9:16 portrait callout bounds in browser-spotlight: { x: 0.075, y: 0.55, w: 0.85, h: 0.19 }
    const pin9x16 = await reelPinCreateHandler.execute(ctx, {
      params: { id: 'release-1-0-teaser' },
      body: {
        timeMs: sampleTimeMs,
        aspect: '9:16',
        rect: { x: 0.15, y: 0.57, w: 0.65, h: 0.14 },
      },
    });
    expect(pin9x16.pin.aspect).toBe('9:16');
    expect(pin9x16.pin.hitLayers[0]?.id).toBe('s2-spotlight:callout');

    const inspected = await reelPinInspectHandler.execute(ctx, {
      params: { id: 'release-1-0-teaser', pinId: pin16x9.pin.id },
    });
    expect(inspected.pin.id).toBe(pin16x9.pin.id);
    expect(inspected.scene?.id).toBe('s2-spotlight');
  });

  // case: S-499.5
  it('verifies magic-byte image/audio imports and blocks non-media bytes, .env/.key/.git LFI, outside roots, and secured localFilePath', async () => {
    const db = new VideoTestDocumentDatabase();
    const localCtx = createVideoRestContext({ cwd, db, mode: 'local' });

    await reelsCreateHandler.execute(localCtx, {
      body: { id: 'release-1-0-teaser', title: 'KB Labs 1.0' },
    });

    // 1. Valid workspace WAV file in local mode
    const wavPath = join(cwd, 'voiceover.wav');
    writeFileSync(wavPath, SAMPLE_WAV_BUFFER);
    const wavImported = await reelAssetsHandler.execute(localCtx, {
      params: { id: 'release-1-0-teaser' },
      body: { id: 'vo-1', label: 'Intro VO', localFilePath: 'voiceover.wav' },
    });
    expect(wavImported.asset.kind).toBe('audio');
    expect(wavImported.asset.mimeType).toBe('audio/wav');

    // 2. Non-media text bytes -> 400 KB_RUNTIME_INPUT_INVALID
    await expectRestError(
      () =>
        reelAssetsHandler.execute(localCtx, {
          params: { id: 'release-1-0-teaser' },
          body: {
            label: 'Not Media',
            base64Data: Buffer.from('plain text secret content').toString('base64'),
          },
        }),
      400,
      'KB_RUNTIME_INPUT_INVALID',
    );

    // 3. Sensitive paths inside workspace (.env, private.key) -> 403 KB_AUTH_FORBIDDEN
    writeFileSync(join(cwd, '.env.production'), SAMPLE_PNG_BUFFER);
    writeFileSync(join(cwd, 'signing.key'), SAMPLE_PNG_BUFFER);
    await expectRestError(
      () =>
        reelAssetsHandler.execute(localCtx, {
          params: { id: 'release-1-0-teaser' },
          body: { label: 'Env leak', localFilePath: '.env.production' },
        }),
      403,
      'KB_AUTH_FORBIDDEN',
    );
    await expectRestError(
      () =>
        reelAssetsHandler.execute(localCtx, {
          params: { id: 'release-1-0-teaser' },
          body: { label: 'Key leak', localFilePath: 'signing.key' },
        }),
      403,
      'KB_AUTH_FORBIDDEN',
    );

    // 4. Outside workspace / AgentDesk roots -> 403 KB_AUTH_FORBIDDEN
    const outsidePng = join(outsideDir, 'outside.png');
    writeFileSync(outsidePng, SAMPLE_PNG_BUFFER);
    await expectRestError(
      () =>
        reelAssetsHandler.execute(localCtx, {
          params: { id: 'release-1-0-teaser' },
          body: { label: 'Outside file', localFilePath: outsidePng },
        }),
      403,
      'KB_AUTH_FORBIDDEN',
    );

    // 5. Secured mode blocks ANY localFilePath with 403 KB_AUTH_FORBIDDEN while allowing base64 PNG
    const validLocalPng = join(cwd, 'shot.png');
    writeFileSync(validLocalPng, SAMPLE_PNG_BUFFER);
    const securedCtx = createVideoRestContext({
      cwd,
      db,
      mode: 'secured',
      tenantId: 'tenant-s',
      projectId: 'proj-s',
    });
    await reelsCreateHandler.execute(securedCtx, {
      body: { id: 'secured-reel', title: 'Secured' },
    });
    await expectRestError(
      () =>
        reelAssetsHandler.execute(securedCtx, {
          params: { id: 'secured-reel' },
          body: { label: 'Host File', localFilePath: validLocalPng },
        }),
      403,
      'KB_AUTH_FORBIDDEN',
    );

    const securedBase64 = await reelAssetsHandler.execute(securedCtx, {
      params: { id: 'secured-reel' },
      body: {
        id: 'desk-shot',
        label: 'AgentDesk Capture',
        base64Data: SAMPLE_PNG_BUFFER.toString('base64'),
        focusRect: { x: 0.2, y: 0.2, w: 0.5, h: 0.4 },
      },
    });
    expect(securedBase64.asset.mimeType).toBe('image/png');
    expect(securedBase64.asset.sha256).toHaveLength(64);
  });

  // case: S-499.6
  it('renders MP4 via live kb.agent-reel-api/1 HTTP double, serves HTTP 206 Range in local mode, and streams 384 KB authenticated chunks in secured mode', async () => {
    const db = new VideoTestDocumentDatabase();
    const localCtx = createVideoRestContext({ cwd, db, mode: 'local' });

    await reelsCreateHandler.execute(localCtx, {
      body: { id: 'release-1-0-teaser', title: 'KB Labs 1.0' },
    });

    // Offline engine check
    process.env.AGENT_REEL_URL = 'http://127.0.0.1:59995';
    process.env.AGENT_REEL_TOKEN = 'test-tok';
    const offlineStatus = await engineStatusHandler.execute(localCtx, {});
    expect(offlineStatus.reachable).toBe(false);
    await expectRestError(
      () =>
        reelExportStartHandler.execute(localCtx, {
          params: { id: 'release-1-0-teaser' },
          body: { aspect: '16:9', fps: 60 },
        }),
      503,
      'VIDEO_ENGINE_UNAVAILABLE',
    );

    // Online engine double
    const engine = await startAgentReelProtocolDouble('secret-reel-tok');
    try {
      process.env.AGENT_REEL_URL = engine.baseUrl;
      process.env.AGENT_REEL_TOKEN = engine.token;

      const onlineStatus = await engineStatusHandler.execute(localCtx, {});
      expect(onlineStatus).toMatchObject({
        reachable: true,
        version: '1.4.0-test',
        authenticated: true,
      });

      // Local mode export includes directStreamUrl supporting HTTP 206 Partial Content
      const localExp = await reelExportStartHandler.execute(localCtx, {
        params: { id: 'release-1-0-teaser' },
        body: { aspect: '16:9', fps: 60, wait: true },
      });
      expect(localExp.export.status).toBe('ready');
      expect(localExp.export.directStreamUrl).toContain('/media/');

      const rangeRes = await fetch(localExp.export.directStreamUrl!, {
        headers: { Range: 'bytes=0-15' },
      });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get('content-range')).toMatch(/^bytes 0-15\/\d+$/);
      const headerSlice = Buffer.from(await rangeRes.arrayBuffer());
      expect(headerSlice.subarray(4, 12).toString('ascii')).toBe('ftypisom');

      // Secured mode export omits directStreamUrl and streams full 500 KB MP4 in 384 KB chunks
      const securedCtx = createVideoRestContext({
        cwd,
        db,
        mode: 'secured',
        tenantId: 'acme',
        projectId: 'launchpad',
      });
      await reelsCreateHandler.execute(securedCtx, {
        body: { id: 'secured-launch', title: 'Secured Launch' },
      });
      const securedExp = await reelExportStartHandler.execute(securedCtx, {
        params: { id: 'secured-launch' },
        body: { aspect: '9:16', fps: 60, wait: true },
      });
      expect(securedExp.export.directStreamUrl).toBeUndefined();
      expect(engine.observedNamespaces).toContain('acme::launchpad');

      const exportsList = await reelExportsListHandler.execute(securedCtx, {
        params: { id: 'secured-launch' },
      });
      expect(exportsList.exports).toHaveLength(1);

      const exportDetail = await reelExportDetailHandler.execute(securedCtx, {
        params: { id: 'secured-launch', exportId: securedExp.export.id },
      });
      expect(exportDetail.export.byteSize).toBe(500 * 1024);

      const assembled: Buffer[] = [];
      let offset = 0;
      let eof = false;
      let chunkCalls = 0;
      while (!eof) {
        const chunk = await reelExportChunkHandler.execute(securedCtx, {
          params: { id: 'secured-launch', exportId: securedExp.export.id },
          query: { offset, limit: 393_216 },
        });
        chunkCalls += 1;
        expect(chunk.mimeType).toBe('video/mp4');
        expect(chunk.byteLength).toBeLessThanOrEqual(393_216);
        const buf = Buffer.from(chunk.base64, 'base64');
        expect(buf.length).toBe(chunk.byteLength);
        assembled.push(buf);
        offset += chunk.byteLength;
        eof = chunk.eof;
      }
      expect(chunkCalls).toBe(2); // 384 KB + 116 KB = 500 KB
      const fullMp4 = Buffer.concat(assembled);
      expect(fullMp4.length).toBe(500 * 1024);
      expect(fullMp4.subarray(4, 12).toString('ascii')).toBe('ftypisom');
    } finally {
      await engine.close();
    }
  });

  // case: S-499.7
  it('enforces 401 unauthenticated, 404 cross-tenant/cross-project isolation, and Tier-1/Tier-2 viewer/developer/admin RBAC in secured mode', async () => {
    const db = new VideoTestDocumentDatabase();

    const unauthCtx = createVideoRestContext({
      cwd,
      db,
      mode: 'secured',
      tenantId: 'acme',
      projectId: 'proj-1',
      caller: buildCaller({ authenticated: false }),
    });
    const noCallerCtx = createVideoRestContext({
      cwd,
      db,
      mode: 'secured',
      tenantId: 'acme',
      projectId: 'proj-1',
      caller: null,
    });
    const viewerCtx = createVideoRestContext({
      cwd,
      db,
      mode: 'secured',
      tenantId: 'acme',
      projectId: 'proj-1',
      caller: buildCaller({
        tenantId: 'acme',
        projectId: 'proj-1',
        permissions: [`plugin:${VIDEO_PLUGIN_ID}:access`],
      }),
    });
    const devCtx = createVideoRestContext({
      cwd,
      db,
      mode: 'secured',
      tenantId: 'acme',
      projectId: 'proj-1',
      caller: buildCaller({
        tenantId: 'acme',
        projectId: 'proj-1',
        permissions: [
          `plugin:${VIDEO_PLUGIN_ID}:access`,
          `plugin:${VIDEO_PLUGIN_ID}:write`,
        ],
      }),
    });
    const adminCtx = createVideoRestContext({
      cwd,
      db,
      mode: 'secured',
      tenantId: 'acme',
      projectId: 'proj-1',
      caller: buildCaller({
        tenantId: 'acme',
        projectId: 'proj-1',
        permissions: [
          `plugin:${VIDEO_PLUGIN_ID}:access`,
          `plugin:${VIDEO_PLUGIN_ID}:write`,
          `plugin:${VIDEO_PLUGIN_ID}:manage`,
        ],
      }),
    });
    const otherProjectAdminCtx = createVideoRestContext({
      cwd,
      db,
      mode: 'secured',
      tenantId: 'acme',
      projectId: 'proj-2',
      caller: buildCaller({
        tenantId: 'acme',
        projectId: 'proj-2',
        permissions: ['*'],
      }),
    });
    const otherTenantAdminCtx = createVideoRestContext({
      cwd,
      db,
      mode: 'secured',
      tenantId: 'beta-corp',
      projectId: 'proj-1',
      caller: buildCaller({
        tenantId: 'beta-corp',
        projectId: 'proj-1',
        permissions: ['*'],
      }),
    });

    // 1. Unauthenticated -> 401 KB_AUTH_REQUIRED
    await expectRestError(() => overviewHandler.execute(unauthCtx, {}), 401, 'KB_AUTH_REQUIRED');
    await expectRestError(() => reelsListHandler.execute(noCallerCtx, {}), 401, 'KB_AUTH_REQUIRED');

    // 2. Developer creates reel, pins, updates script
    await reelsCreateHandler.execute(devCtx, {
      body: { id: 'secret-roadmap', title: 'Confidential Q4 Launch' },
    });
    const devPin = await reelPinCreateHandler.execute(devCtx, {
      params: { id: 'secret-roadmap' },
      body: { timeMs: 1000, rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.3 } },
    });

    // 3. Cross-project and cross-tenant callers see zero reels and get 404 with zero data leakage
    const otherProjList = await reelsListHandler.execute(otherProjectAdminCtx, {});
    expect(otherProjList.reels).toHaveLength(0);
    await expectRestError(
      () => reelDetailHandler.execute(otherProjectAdminCtx, { params: { id: 'secret-roadmap' } }),
      404,
      'KB_RUNTIME_RESOURCE_NOT_FOUND',
    );
    await expectRestError(
      () => reelDetailHandler.execute(otherTenantAdminCtx, { params: { id: 'secret-roadmap' } }),
      404,
      'KB_RUNTIME_RESOURCE_NOT_FOUND',
    );
    await expectRestError(
      () => reelDeleteHandler.execute(otherProjectAdminCtx, { params: { id: 'secret-roadmap' } }),
      404,
      'KB_RUNTIME_RESOURCE_NOT_FOUND',
    );

    // 4. Viewer can read all read-only endpoints, but every mutation fails closed with 403 KB_AUTH_FORBIDDEN
    const viewerDetail = await reelDetailHandler.execute(viewerCtx, {
      params: { id: 'secret-roadmap' },
    });
    expect(viewerDetail.reel.id).toBe('secret-roadmap');
    const viewerPin = await reelPinInspectHandler.execute(viewerCtx, {
      params: { id: 'secret-roadmap', pinId: devPin.pin.id },
    });
    expect(viewerPin.pin.id).toBe(devPin.pin.id);

    await expectRestError(
      () => reelsCreateHandler.execute(viewerCtx, { body: { id: 'v', title: 'V' } }),
      403,
      'KB_AUTH_FORBIDDEN',
    );
    await expectRestError(
      () =>
        reelScriptHandler.execute(viewerCtx, {
          params: { id: 'secret-roadmap' },
          body: { script: [{ id: 'b1', sceneId: 's1-hook', text: 'Nope' }] },
        }),
      403,
      'KB_AUTH_FORBIDDEN',
    );
    await expectRestError(
      () =>
        reelStoryboardHandler.execute(viewerCtx, {
          params: { id: 'secret-roadmap' },
          body: { theme: 'paper' },
        }),
      403,
      'KB_AUTH_FORBIDDEN',
    );
    await expectRestError(
      () =>
        reelAssetsHandler.execute(viewerCtx, {
          params: { id: 'secret-roadmap' },
          body: { label: 'X', base64Data: SAMPLE_PNG_BUFFER.toString('base64') },
        }),
      403,
      'KB_AUTH_FORBIDDEN',
    );
    await expectRestError(
      () =>
        reelPinCreateHandler.execute(viewerCtx, {
          params: { id: 'secret-roadmap' },
          body: { timeMs: 500, rect: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } },
        }),
      403,
      'KB_AUTH_FORBIDDEN',
    );
    await expectRestError(
      () =>
        reelExportStartHandler.execute(viewerCtx, {
          params: { id: 'secret-roadmap' },
          body: {},
        }),
      403,
      'KB_AUTH_FORBIDDEN',
    );
    await expectRestError(
      () => reelDeleteHandler.execute(viewerCtx, { params: { id: 'secret-roadmap' } }),
      403,
      'KB_AUTH_FORBIDDEN',
    );

    // 5. Developer cannot delete reel (requires manage) -> 403 KB_AUTH_FORBIDDEN
    await expectRestError(
      () => reelDeleteHandler.execute(devCtx, { params: { id: 'secret-roadmap' } }),
      403,
      'KB_AUTH_FORBIDDEN',
    );

    // 6. Project-admin (manage) deletes reel cleanly
    const deleted = await reelDeleteHandler.execute(adminCtx, {
      params: { id: 'secret-roadmap' },
    });
    expect(deleted).toEqual({ deleted: true, reelId: 'secret-roadmap' });
    await expectRestError(
      () => reelDetailHandler.execute(adminCtx, { params: { id: 'secret-roadmap' } }),
      404,
      'KB_RUNTIME_RESOURCE_NOT_FOUND',
    );
  });
});
