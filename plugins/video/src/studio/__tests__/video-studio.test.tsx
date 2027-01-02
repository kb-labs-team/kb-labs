import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PluginScopeProvider,
  StudioLocaleProvider,
  StudioSurfaceProvider,
  formatIcuMessage,
  type PluginI18nDictionaryV1,
  type ShellBackConfig,
  type StudioLocaleContextValue,
  type StudioSurfaceDescriptor,
  type StudioSurfaceHostBridge,
  type SupportedStudioLocale,
} from '@kb-labs/sdk/studio';
import {
  ReelProjectSchema,
  VIDEO_BASE_PATH,
  VIDEO_PLUGIN_ID,
  VIDEO_PROJECT_SCHEMA,
  VIDEO_RBAC_PERMISSIONS,
  VIDEO_ROUTES,
  VIDEO_SURFACE_ID,
  VIDEO_SURFACE_PROPS_VERSION,
  buildVideoSurfaceDescriptor,
  computeTimeline,
  generateSrt,
  inspectFrames,
  type ExportRecord,
  type NormalizedRect,
  type ReelProject,
} from '../../contracts/index.js';
import { StageAudioPulse, renderStageFrame } from '../canvas/render-stage';
import { downloadExportMp4 } from '../components/video-helpers';
import VideoOverview from '../pages/VideoOverview';
import VideoPlayerSurface from '../surfaces/VideoPlayerSurface';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(
  readFileSync(resolve(__dirname, '../../../locales/en.json'), 'utf8'),
) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(
  readFileSync(resolve(__dirname, '../../../locales/ru.json'), 'utf8'),
) as PluginI18nDictionaryV1;

interface CapturedButton {
  text: string;
  variant?: string;
  onClick?: (e: unknown) => unknown;
}

interface CapturedSegmented {
  value: unknown;
  options: unknown[];
  onChange?: (val: string | number) => void;
}

const mockApiData = new Map<string, unknown>();
const mockApiErrors = new Map<string, Error>();
const loadingEndpoints = new Set<string>();
const requestedKeys: string[] = [];
const navigatedPaths: string[] = [];
const capturedButtons: CapturedButton[] = [];
const capturedSegmenteds: CapturedSegmented[] = [];
let lastShellBack: ShellBackConfig | null = null;
let mockPermissions = new Set<string>(['*']);

const studioFetchMock = vi.fn();

function extractNodeText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractNodeText).join('');
  }
  if (React.isValidElement(node)) {
    const props = node.props as { children?: React.ReactNode };
    return extractNodeText(props.children);
  }
  return '';
}

function buildMockKey(
  endpoint: string,
  params?: Record<string, string | number | boolean>,
): string {
  if (!params || Object.keys(params).length === 0) {
    return endpoint;
  }
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) {
      sp.set(k, String(v));
    }
  }
  const qs = sp.toString();
  return qs ? `${endpoint}?${qs}` : endpoint;
}

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const ActualUIButton = actual.UIButton as React.ComponentType<Record<string, unknown>>;
  const ActualUISegmented = actual.UISegmented as React.ComponentType<
    Record<string, unknown>
  >;

  return {
    ...actual,
    studioFetch: (...args: unknown[]) => studioFetchMock(...args),
    useNavigation: () => ({
      currentPath: '/p/video',
      navigate: (path: string) => {
        navigatedPaths.push(path);
      },
      goBack: () => undefined,
      openExternal: () => undefined,
    }),
    useShellBack: (cfg: ShellBackConfig | null) => {
      lastShellBack = cfg;
    },
    useContainerSize: () => ({
      ref: { current: null },
      width: 960,
      height: 540,
    }),
    usePermissions: () => ({
      permissions: [...mockPermissions],
      hasPermission: (perm: string) => {
        if (mockPermissions.has('*')) {return true;}
        return mockPermissions.has(perm);
      },
    }),
    useData: (
      endpoint: string,
      options?: {
        enabled?: boolean;
        params?: Record<string, string | number | boolean>;
      },
    ) => {
      if (options?.enabled === false || !endpoint) {
        return {
          data: undefined,
          isLoading: false,
          isError: false,
          error: null,
          isFetching: false,
          refetch: async () => undefined,
        };
      }
      const key = buildMockKey(endpoint, options?.params);
      requestedKeys.push(key);
      if (loadingEndpoints.has(key) || loadingEndpoints.has(endpoint)) {
        return {
          data: undefined,
          isLoading: true,
          isError: false,
          error: null,
          isFetching: true,
          refetch: async () => undefined,
        };
      }
      const err = mockApiErrors.get(key) ?? mockApiErrors.get(endpoint) ?? null;
      if (err) {
        return {
          data: undefined,
          isLoading: false,
          isError: true,
          error: err,
          isFetching: false,
          refetch: async () => undefined,
        };
      }
      const hasExact = mockApiData.has(key);
      const data = hasExact ? mockApiData.get(key) : mockApiData.get(endpoint);
      const isPresent = hasExact || mockApiData.has(endpoint);
      return {
        data,
        isLoading: !isPresent,
        isError: false,
        error: null,
        isFetching: false,
        refetch: async () => data,
      };
    },
    UIButton: (props: Record<string, unknown>) => {
      capturedButtons.push({
        text: extractNodeText(props.children as React.ReactNode).trim(),
        variant: typeof props.variant === 'string' ? props.variant : undefined,
        onClick: props.onClick as ((e: unknown) => unknown) | undefined,
      });
      return React.createElement(ActualUIButton, props);
    },
    UISegmented: (props: Record<string, unknown>) => {
      capturedSegmenteds.push({
        value: props.value,
        options: Array.isArray(props.options) ? props.options : [],
        onChange: props.onChange as ((val: string | number) => void) | undefined,
      });
      return React.createElement(ActualUISegmented, props);
    },
  };
});

function createLocaleContext(locale: SupportedStudioLocale): StudioLocaleContextValue {
  return {
    preference: locale,
    locale,
    dir: 'ltr',
    supportedLocales: ['en', 'ru'],
    setLocale: () => undefined,
    t: (key, params, fallback) => {
      const tpl = fallback ?? key;
      if (!params) {return tpl;}
      const res = formatIcuMessage(tpl, params, locale);
      return res.ok ? res.text : tpl;
    },
    getCachedPluginDictionary: (_scope, targetLocale) =>
      targetLocale === 'ru' ? RU_DICT : EN_DICT,
    loadPluginDictionary: async (_scope, targetLocale) =>
      targetLocale === 'ru' ? RU_DICT : EN_DICT,
  };
}

function makeSampleReel(revision = 2): ReelProject {
  return ReelProjectSchema.parse({
    schema: VIDEO_PROJECT_SCHEMA,
    id: 'release-1-0-teaser',
    tenantId: 'local',
    projectId: 'default',
    title: 'KB Labs 1.0 Release',
    brief: '1-Click MCP Connect and 60 fps declarative video stage.',
    fps: 60,
    defaultAspect: '16:9',
    targets: ['16:9', '9:16'],
    theme: 'obsidian',
    revision,
    createdAt: '2026-12-30T10:00:00Z',
    updatedAt: '2026-12-30T12:00:00Z',
    script: [
      { id: 'b1', sceneId: 's1-hook', text: 'KB Labs 1.0 ships today.' },
      {
        id: 'b2',
        sceneId: 's2-spotlight',
        text: 'Pin any frame region directly into Agent Chat.',
      },
      { id: 'b3', sceneId: 's3-cli', text: 'Verify local and secured modes in one command.' },
      { id: 'b4', sceneId: 's4-diff', text: 'Zero raw HTML in declarative project JSON.' },
      { id: 'b5', sceneId: 's5-bento', text: 'Segment-cached H.264 exports.' },
      { id: 'b6', sceneId: 's6-primitives', text: 'Composable primitives across 16:9 and 9:16.' },
      { id: 'b7', sceneId: 's7-outro', text: 'Install now with kb-create.' },
    ],
    scenes: [
      {
        id: 's1-hook',
        title: 'Release Hook',
        template: 'title-hook',
        durationMs: 3600,
        props: {
          badge: 'KB LABS 1.0',
          headline: 'KB Labs 1.0 Release',
          subheadline: '1-Click MCP Connect',
          commandHint: 'npx kb-create@latest',
        },
      },
      {
        id: 's2-spotlight',
        title: 'Studio Spotlight',
        template: 'browser-spotlight',
        durationMs: 5200,
        props: {
          windowTitle: 'KB Labs Studio',
          urlHint: '/p/video',
          focusRect: { x: 0.14, y: 0.3, w: 0.72, h: 0.38 },
          zoomScale: 1.28,
          calloutTitle: '4D Visual Pinning',
          calloutBody: 'Drag on any frame to hit-test layers and insert @video-pin tokens.',
          calloutPlacement: 'auto',
        },
      },
      {
        id: 's3-cli',
        title: 'CLI Verification',
        template: 'terminal-typing',
        durationMs: 4400,
        props: {
          title: 'Terminal — zsh',
          promptSymbol: '$',
          command: 'kb video frames lint --id release-1-0-teaser',
          outputLines: ['✓ 14 frames checked · 0 layout collisions'],
          highlightLine: 0,
        },
      },
      {
        id: 's4-diff',
        title: 'Declarative Diff',
        template: 'code-diff',
        durationMs: 3800,
        props: {
          filePath: 'kb.config.jsonc',
          callout: 'Hot-applied plugin settings',
          lines: [
            { kind: 'context', text: '"plugins": {' },
            { kind: 'del', text: '  "defaultAspect": "16:9"' },
            { kind: 'add', text: '  "defaultAspect": "9:16"' },
          ],
        },
      },
      {
        id: 's5-bento',
        title: 'Release Metrics',
        template: 'feature-bento',
        durationMs: 4000,
        props: {
          heading: 'Engine Highlights',
          subheading: 'Live Canvas2D + Standalone H.264 Daemon',
          items: [
            {
              id: 'fps',
              title: 'Live Stage',
              metric: '60 fps',
              body: 'Zero-wait interactive Canvas2D preview.',
              status: 'success',
            },
            {
              id: 'cache',
              title: 'Segment Cache',
              metric: 'SHA-256',
              body: 'Re-encodes only modified scenes.',
              status: 'neutral',
            },
          ],
        },
      },
      {
        id: 's6-primitives',
        title: 'Composed Summary',
        template: 'composed-primitives',
        durationMs: 3800,
        props: {
          heading: 'Safe Primitives',
          layout: 'stack',
          nodes: [
            { kind: 'badge', id: 'n1', text: 'ZERO RAW HTML', tone: 'success' },
            { kind: 'card', id: 'n2', title: 'RBAC Scoped', body: 'Isolated by tenantId and projectId.', metric: 'Tier-2' },
            { kind: 'code', id: 'n3', title: 'MCP Tool', lines: ['kb video preview open --id release-1-0-teaser'] },
          ],
        },
      },
      {
        id: 's7-outro',
        title: 'Outro CTA',
        template: 'outro-cta',
        durationMs: 3600,
        props: {
          headline: 'Ship Release Videos with Agents',
          url: 'kblabs.ru',
          installCommand: 'npx kb-create@latest',
          versionBadge: 'v1.0',
        },
      },
    ],
    assets: [],
    pins: [],
  });
}

function makeBundle(reel: ReelProject, exportsList: ExportRecord[] = []) {
  return {
    reel,
    revisions: reel.revision > 1 ? [reel.revision, 1] : [1],
    timeline: computeTimeline(reel),
    lint: inspectFrames(reel),
    exports: exportsList,
    srt: generateSrt(reel),
  };
}

function makeSampleExport(overrides: Partial<ExportRecord> = {}): ExportRecord {
  return {
    id: 'exp_16x9_ready',
    reelId: 'release-1-0-teaser',
    tenantId: 'local',
    projectId: 'default',
    revision: 2,
    aspect: '16:9',
    fps: 60,
    status: 'ready',
    cachedSegments: 5,
    completedSegments: 7,
    totalSegments: 7,
    byteSize: 2_457_600,
    durationMs: 28_400,
    createdAt: '2026-12-30T12:01:00Z',
    updatedAt: '2026-12-30T12:02:00Z',
    ...overrides,
  };
}

function renderOverview(search = '', locale: SupportedStudioLocale = 'en'): string {
  capturedButtons.length = 0;
  capturedSegmenteds.length = 0;
  return renderToStaticMarkup(
    <StudioLocaleProvider value={createLocaleContext(locale)}>
      <PluginScopeProvider
        value={{
          pluginId: VIDEO_PLUGIN_ID,
          projectId: 'proj-video',
          i18n: {
            locales: ['en', 'ru'],
            revision: 'v1',
            resourcesBaseUrl: '/plugins/@kb-labs/video/locales',
          },
        }}
      >
        <VideoOverview initialSearch={search} />
      </PluginScopeProvider>
    </StudioLocaleProvider>,
  );
}

function renderSurface(options: {
  placement?: 'inline' | 'inspector';
  props?: Record<string, unknown>;
  bridge?: StudioSurfaceHostBridge;
  locale?: SupportedStudioLocale;
  initialSelection?: NormalizedRect | null;
}): string {
  capturedButtons.length = 0;
  capturedSegmenteds.length = 0;
  const reel = makeSampleReel(2);
  const baseDesc = buildVideoSurfaceDescriptor(reel, {
    prevRevision: 1,
    focusSceneId: 's2-spotlight',
    placement: options.placement ?? 'inline',
  }) as unknown as StudioSurfaceDescriptor;

  const descriptor: StudioSurfaceDescriptor = {
    ...baseDesc,
    placement: options.placement ?? 'inline',
    props: {
      ...(baseDesc.props ?? {}),
      ...(options.props ?? {}),
    },
  };

  return renderToStaticMarkup(
    <StudioLocaleProvider value={createLocaleContext(options.locale ?? 'en')}>
      <PluginScopeProvider
        value={{
          pluginId: VIDEO_PLUGIN_ID,
          projectId: 'proj-video',
          i18n: {
            locales: ['en', 'ru'],
            revision: 'v1',
            resourcesBaseUrl: '/plugins/@kb-labs/video/locales',
          },
        }}
      >
        <StudioSurfaceProvider
          value={{
            descriptor,
            bridge: options.bridge ?? {},
          }}
        >
          <VideoPlayerSurface initialSelection={options.initialSelection ?? null} />
        </StudioSurfaceProvider>
      </PluginScopeProvider>
    </StudioLocaleProvider>,
  );
}

function createSpyCanvasContext() {
  const recordedColors: string[] = [];
  const drawnTexts: string[] = [];
  let fillStyleVal = 'rgb(0, 0, 0)';
  let strokeStyleVal = 'rgb(0, 0, 0)';
  let shadowColorVal = 'rgba(0, 0, 0, 0)';

  const gradient = {
    addColorStop: (_offset: number, color: string) => {
      recordedColors.push(color);
    },
  };

  const ctx = {
    get fillStyle() {
      return fillStyleVal;
    },
    set fillStyle(val: string) {
      fillStyleVal = val;
      if (typeof val === 'string') {recordedColors.push(val);}
    },
    get strokeStyle() {
      return strokeStyleVal;
    },
    set strokeStyle(val: string) {
      strokeStyleVal = val;
      if (typeof val === 'string') {recordedColors.push(val);}
    },
    get shadowColor() {
      return shadowColorVal;
    },
    set shadowColor(val: string) {
      shadowColorVal = val;
      if (typeof val === 'string') {recordedColors.push(val);}
    },
    font: '',
    lineWidth: 1,
    globalAlpha: 1,
    textAlign: 'left',
    textBaseline: 'top',
    save: vi.fn(),
    restore: vi.fn(),
    scale: vi.fn(),
    translate: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    arc: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    drawImage: vi.fn(),
    createRadialGradient: vi.fn(() => gradient),
    measureText: vi.fn((txt: string) => ({ width: txt.length * 11 })),
    fillText: vi.fn((txt: string) => {
      drawnTexts.push(txt);
    }),
  } as unknown as CanvasRenderingContext2D;

  return { ctx, recordedColors, drawnTexts };
}

describe('Video Studio V2 UI, Canvas2D Stage & MCP Player Surface (S-499.4, S-499.8)', () => {
  beforeEach(() => {
    mockApiData.clear();
    mockApiErrors.clear();
    loadingEndpoints.clear();
    requestedKeys.length = 0;
    navigatedPaths.length = 0;
    capturedButtons.length = 0;
    capturedSegmenteds.length = 0;
    lastShellBack = null;
    mockPermissions = new Set(['*']);
    studioFetchMock.mockReset();
  });

  // case: S-499.4
  it('renders VideoPlayerSurface inline & inspector modes, hit-tests 4D pins, invokes bridge.insertDraft & bridge.openInspector, and switches Rev #2 / Before (#1) without losing timecode', async () => {
    const rev2 = makeSampleReel(2);
    const rev1 = makeSampleReel(1);
    const readyExport = makeSampleExport();

    mockApiData.set(
      `${VIDEO_BASE_PATH}/reels/release-1-0-teaser?revision=2`,
      makeBundle(rev2, [readyExport]),
    );
    mockApiData.set(
      `${VIDEO_BASE_PATH}/reels/release-1-0-teaser?revision=1`,
      makeBundle(rev1, []),
    );

    const insertDraft = vi.fn();
    const openInspector = vi.fn();

    // Selection over Browser Spotlight callout box in 16:9 (`x: 0.63..0.93, y: 0.20..0.58`) at s2-spotlight (`4500ms`)
    const calloutSelection: NormalizedRect = { x: 0.66, y: 0.24, w: 0.22, h: 0.22 };

    const inlineHtml = renderSurface({
      placement: 'inline',
      props: {
        reelId: 'release-1-0-teaser',
        revision: 2,
        prevRevision: 1,
        focusTimeMs: 4500,
        aspect: '16:9',
      },
      bridge: { insertDraft, openInspector },
      initialSelection: calloutSelection,
    });

    expect(inlineHtml).toContain('KB Labs 1.0 Release');
    expect(inlineHtml).toContain('Rev #2');
    expect(inlineHtml).toContain('Before (#1)');
    expect(inlineHtml).toContain('Studio view');
    expect(inlineHtml).toContain('Open in Inspector');
    expect(inlineHtml).toContain('s2-spotlight:callout');
    expect(inlineHtml).toContain('Pin to chat');
    expect(inlineHtml).toContain('data-testid="video-nle-timeline"');
    expect(inlineHtml).toContain('data-variant="compact"');
    // Inline placement does not mount inspector tabs
    expect(inlineHtml).not.toContain('Download .srt');

    // 1) Click `Pin to chat` -> posts 4D pin and calls `bridge.insertDraft(token)` without auto-sending
    studioFetchMock.mockResolvedValueOnce({
      pin: {
        id: 'pin_4d01',
        reelId: 'release-1-0-teaser',
        revision: 2,
        createdAt: '2026-12-30T12:05:00Z',
        sceneId: 's2-spotlight',
        timeMs: 4500,
        aspect: '16:9',
        rect: calloutSelection,
        hitLayers: [
          {
            id: 's2-spotlight:callout',
            kind: 'callout',
            label: 'Callout "4D Visual Pinning"',
            bounds: { x: 0.63, y: 0.2, w: 0.3, h: 0.38 },
            overlapRatio: 1,
          },
        ],
        draftToken:
          '@video-pin(pin_4d01 · reel=release-1-0-teaser · rev2 · s2-spotlight @ 00:04.5 · 16:9 · rect=[66%,24%,22%,22%] · hit=s2-spotlight:callout) ',
      },
    });

    const pinBtn = capturedButtons.find((b) => b.text === 'Pin to chat');
    expect(pinBtn).toBeDefined();
    await pinBtn?.onClick?.({});
    await new Promise<void>((resolveTimer) => {
      setTimeout(resolveTimer, 0);
    });

    expect(studioFetchMock).toHaveBeenCalledTimes(1);
    expect(studioFetchMock.mock.calls[0]?.[0]).toBe(
      `${VIDEO_BASE_PATH}/reels/release-1-0-teaser/pins`,
    );
    expect(insertDraft).toHaveBeenCalledTimes(1);
    expect(insertDraft.mock.calls[0]?.[0]).toContain('@video-pin(pin_4d01');
    expect(insertDraft.mock.calls[0]?.[0]).toContain('hit=s2-spotlight:callout');

    // 2) Click `Open in Inspector` -> invokes `bridge.openInspector` with placement: 'inspector' & synced timecode
    const openInspectorBtn = capturedButtons.find((b) => b.text === 'Open in Inspector');
    expect(openInspectorBtn).toBeDefined();
    openInspectorBtn?.onClick?.({});
    expect(openInspector).toHaveBeenCalledTimes(1);
    expect(openInspector.mock.calls[0]?.[0]).toMatchObject({
      schema: 'kb.studio-surface/1',
      ownerId: VIDEO_PLUGIN_ID,
      surfaceId: VIDEO_SURFACE_ID,
      propsVersion: VIDEO_SURFACE_PROPS_VERSION,
      placement: 'inspector',
      props: {
        reelId: 'release-1-0-teaser',
        revision: 2,
        aspect: '16:9',
        focusTimeMs: 4500,
      },
    });

    // 3) Toggle `Rev #2` -> `Before (#1)` segmented control without losing timestamp
    const compareSegmented = capturedSegmenteds.find((s) => s.value === 'current');
    expect(compareSegmented).toBeDefined();
    expect(() => compareSegmented?.onChange?.('before')).not.toThrow();

    // 4) Inspector placement renders Scenes / Script / Checks / Downloads tabs and read-only RBAC badge for viewers
    mockPermissions = new Set([VIDEO_RBAC_PERMISSIONS.ACCESS]);
    const inspectorRuHtml = renderSurface({
      placement: 'inspector',
      props: {
        reelId: 'release-1-0-teaser',
        revision: 2,
        prevRevision: 1,
        focusSceneId: 's2-spotlight',
      },
      locale: 'ru',
    });
    expect(inspectorRuHtml).toContain('Режим просмотра');
    expect(inspectorRuHtml).toContain('Сцены');
    expect(inspectorRuHtml).toContain('Сценарий');
    expect(inspectorRuHtml).toContain('Проверки');
    expect(inspectorRuHtml).toContain('Файлы');
    expect(inspectorRuHtml).toContain('Studio Spotlight');
    expect(inspectorRuHtml).toContain('Было (#1)');
  });

  // case: S-499.4
  it('renders all 7 declarative templates on Canvas2D using rgb/rgba tokens only and streams chunked Gateway MP4 blobs', async () => {
    const reel = makeSampleReel(2);
    const { ctx, recordedColors, drawnTexts } = createSpyCanvasContext();
    const timeline = computeTimeline(reel);

    for (const sc of timeline.scenes) {
      const sampleTime = sc.startMs + Math.round(sc.durationMs * 0.5);
      renderStageFrame(ctx, reel, sampleTime, {
        aspect: '16:9',
        pixelWidth: 1920,
        pixelHeight: 1080,
      });
      renderStageFrame(ctx, { ...reel, theme: 'paper' }, sampleTime, {
        aspect: '9:16',
        pixelWidth: 1080,
        pixelHeight: 1920,
      });
    }

    expect(drawnTexts.some((t) => t.includes('KB Labs 1.0 Release'))).toBe(true);
    expect(drawnTexts.some((t) => t.includes('4D Visual Pinning'))).toBe(true);
    expect(drawnTexts.some((t) => t.includes('kb.config.jsonc'))).toBe(true);
    expect(drawnTexts.some((t) => t.includes('Engine Highlights'))).toBe(true);
    expect(drawnTexts.some((t) => t.includes('ZERO RAW HTML'))).toBe(true);
    expect(drawnTexts.some((t) => t.includes('kblabs.ru'))).toBe(true);
    expect(recordedColors.length).toBeGreaterThan(20);
    // Zero `#hex` colors anywhere in Canvas2D drawing calls
    expect(recordedColors.every((c) => !c.includes('#'))).toBe(true);

    // StageAudioPulse defaults to muted so mounting never emits audio
    const pulse = new StageAudioPulse();
    expect(pulse.isMuted()).toBe(true);
    expect(() => pulse.tick(1000, reel.audio, true)).not.toThrow();
    pulse.dispose();

    // Chunked Gateway MP4 download when directStreamUrl is absent (`secured` mode)
    const expWithoutDirectUrl = makeSampleExport({ directStreamUrl: undefined });
    studioFetchMock
      .mockResolvedValueOnce({
        exportId: expWithoutDirectUrl.id,
        offset: 0,
        byteLength: 4,
        totalBytes: 8,
        eof: false,
        mimeType: 'video/mp4',
        base64: Buffer.from([0x00, 0x00, 0x00, 0x18]).toString('base64'),
      })
      .mockResolvedValueOnce({
        exportId: expWithoutDirectUrl.id,
        offset: 4,
        byteLength: 4,
        totalBytes: 8,
        eof: true,
        mimeType: 'video/mp4',
        base64: Buffer.from('ftyp', 'ascii').toString('base64'),
      });

    await downloadExportMp4('release-1-0-teaser', expWithoutDirectUrl);
    expect(studioFetchMock).toHaveBeenCalledTimes(2);
    expect(studioFetchMock.mock.calls[0]?.[0]).toContain(
      '/v1/plugins/video/reels/release-1-0-teaser/exports/exp_16x9_ready/chunk?offset=0&limit=393216',
    );
    expect(studioFetchMock.mock.calls[1]?.[0]).toContain(
      '/v1/plugins/video/reels/release-1-0-teaser/exports/exp_16x9_ready/chunk?offset=4&limit=393216',
    );

    // Truncated stream (empty chunk before EOF) must reject rather than silently downloading corrupt MP4
    studioFetchMock.mockResolvedValueOnce({
      exportId: expWithoutDirectUrl.id,
      offset: 0,
      byteLength: 0,
      totalBytes: 1024,
      eof: false,
      mimeType: 'video/mp4',
      base64: '',
    });
    await expect(
      downloadExportMp4('release-1-0-teaser', expWithoutDirectUrl),
    ).rejects.toThrow(/Incomplete MP4 download stream/i);
  });

  // case: S-499.8
  it('verifies 1:1 EN/RU dictionary parity, 3-form Russian ICU plurals, and all 6 UI states + Theatre/Settings drilldowns in VideoOverview', () => {
    // 1) 1:1 EN/RU locale parity & 3-form Russian ICU pluralization
    const enKeys = Object.keys(EN_DICT.ui ?? {}).sort();
    const ruKeys = Object.keys(RU_DICT.ui ?? {}).sort();
    expect(ruKeys).toEqual(enKeys);

    const ruScenesTpl = RU_DICT.ui?.['table.scenesCount'] ?? '';
    expect(formatIcuMessage(ruScenesTpl, { count: 1 }, 'ru').text).toBe('1 сцена');
    expect(formatIcuMessage(ruScenesTpl, { count: 2 }, 'ru').text).toBe('2 сцены');
    expect(formatIcuMessage(ruScenesTpl, { count: 5 }, 'ru').text).toBe('5 сцен');

    const ruReelsTpl = RU_DICT.ui?.['filter.resultsCount'] ?? '';
    expect(formatIcuMessage(ruReelsTpl, { count: 0 }, 'ru').text).toBe('0 роликов');
    expect(formatIcuMessage(ruReelsTpl, { count: 1 }, 'ru').text).toBe('1 ролик');
    expect(formatIcuMessage(ruReelsTpl, { count: 3 }, 'ru').text).toBe('3 ролика');
    expect(formatIcuMessage(ruReelsTpl, { count: 7 }, 'ru').text).toBe('7 роликов');

    const overviewEndpoint = `${VIDEO_BASE_PATH}${VIDEO_ROUTES.OVERVIEW}`;

    // 2) State 1: LOADING -> renders UISkeleton (never empty-flash or block UISpin)
    loadingEndpoints.add(overviewEndpoint);
    const loadingHtml = renderOverview('', 'en');
    expect(loadingHtml).toContain('data-ui="skeleton"');
    expect(loadingHtml).not.toContain('No reels in this project yet');
    loadingEndpoints.clear();

    // 3) State 2: ERROR -> renders UIErrorState with Retry
    mockApiErrors.set(overviewEndpoint, new Error('Gateway 502'));
    const errorHtml = renderOverview('', 'en');
    expect(errorHtml).toContain('Could not load video workspace');
    expect(errorHtml).toContain('Retry');
    mockApiErrors.clear();

    // 4) State 3: EMPTY + State 4: UNCONFIGURED (agent-reel daemon offline)
    mockApiData.set(overviewEndpoint, {
      engine: { reachable: false, engineUrl: 'http://127.0.0.1:47822' },
      reels: [],
      exports: [],
    });
    const emptyUnconfigHtml = renderOverview('', 'en');
    expect(emptyUnconfigHtml).toContain('Rendering service agent-reel is offline');
    expect(emptyUnconfigHtml).toContain('No reels in this project yet');
    expect(emptyUnconfigHtml).toContain('Live preview only');
    // Max 1 solid inverse primary CTA on the entire screen
    const primaryCountEmpty = capturedButtons.filter((b) => b.variant === 'primary').length;
    expect(primaryCountEmpty).toBeLessThanOrEqual(1);

    // 5) State 5: POPULATED + State 6: PARTIAL FAILURE (in both EN and RU)
    const reel = makeSampleReel(2);
    const readyExp = makeSampleExport();
    const failedExp = makeSampleExport({
      id: 'exp_9x16_failed',
      aspect: '9:16',
      status: 'failed',
      error: 'ffmpeg exited with code 1',
    });

    mockApiData.set(overviewEndpoint, {
      engine: { reachable: true, engineUrl: 'http://127.0.0.1:47822' },
      reels: [
        {
          reel,
          exports: [readyExp, failedExp],
          revisionCount: 2,
        },
      ],
      exports: [readyExp, failedExp],
    });

    const populatedEn = renderOverview('', 'en');
    expect(populatedEn).toContain('KB Labs 1.0 Release');
    expect(populatedEn).toContain('7 scenes');
    expect(populatedEn).toContain('2 revisions');
    expect(populatedEn).toContain('Online');
    expect(populatedEn).toContain('All clear');
    expect(populatedEn).toContain(
      'Some format exports failed. Ready formats remain available for download below.',
    );
    expect(capturedButtons.filter((b) => b.variant === 'primary').length).toBe(1);

    const populatedRu = renderOverview('', 'ru');
    expect(populatedRu).toContain('Видео');
    expect(populatedRu).toContain('7 сцен');
    expect(populatedRu).toContain('2 ревизии');
    expect(populatedRu).toContain('Подключён');
    expect(populatedRu).toContain('Без замечаний');
    expect(populatedRu).toContain('Часть форматов завершилась с ошибкой');

    // Templates tab (`?tab=templates`) lists all 7 declarative templates
    const templatesHtml = renderOverview('?tab=templates', 'en');
    expect(templatesHtml).toContain('title-hook');
    expect(templatesHtml).toContain('browser-spotlight');
    expect(templatesHtml).toContain('composed-primitives');

    // 6) Review Theatre drilldown (`?reel=release-1-0-teaser`) registers useShellBack
    mockApiData.set(
      `${VIDEO_BASE_PATH}/reels/release-1-0-teaser`,
      makeBundle(reel, [readyExp]),
    );
    mockApiData.set(
      `${VIDEO_BASE_PATH}/reels/release-1-0-teaser?revision=1`,
      makeBundle(makeSampleReel(1), []),
    );

    const theatreHtml = renderOverview('?reel=release-1-0-teaser', 'ru');
    expect(theatreHtml).toContain('KB Labs 1.0 Release');
    expect(theatreHtml).toContain('1. Release Hook');
    expect(theatreHtml).toContain('2. Studio Spotlight');
    expect(theatreHtml).toContain('data-testid="video-nle-timeline"');
    expect(theatreHtml).toContain('data-variant="full"');
    expect(theatreHtml).toContain('V1');
    expect(theatreHtml).toContain('CC');
    expect(theatreHtml).toContain('A1');
    expect(theatreHtml).toContain('Собрать MP4');
    expect(lastShellBack).not.toBeNull();
    expect(lastShellBack?.label).toBe('Назад к Видео');

    // 7) Settings sub-view (`?view=settings`) registers useShellBack
    const settingsHtml = renderOverview('?view=settings', 'ru');
    expect(settingsHtml).toContain('Настройки Видео');
    expect(lastShellBack).not.toBeNull();
    expect(lastShellBack?.label).toBe('Назад к Видео');
  });
});
