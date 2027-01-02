import {
  combinePermissions,
  defineCommandFlags,
  kbPlatformPreset,
  type ManifestV3,
} from '@kb-labs/sdk';
import {
  assetImportFlags,
  audioSetFlags,
  pinInspectFlags,
  previewOpenFlags,
  projectCreateFlags,
  projectIdFlags,
  projectListFlags,
  renderStartFlags,
  rollbackFlags,
  scriptUpdateFlags,
  storyboardPatchFlags,
} from './cli/commands/flags.js';
import {
  DEFAULT_VIDEO_PLUGIN_SETTINGS,
  VIDEO_BASE_PATH,
  VIDEO_CACHE_PREFIX,
  VIDEO_COLLECTIONS,
  VIDEO_PLUGIN_ID,
  VIDEO_ROUTES,
  VIDEO_SURFACE_ID,
  VIDEO_SURFACE_PROPS_VERSION,
  VIDEO_USER_OVERRIDABLE_SETTINGS,
  videoSettingsSchema,
} from './contracts/index.js';

const platformServices = {
  cache: [VIDEO_CACHE_PREFIX],
  database: {
    document: {
      collections: [
        VIDEO_COLLECTIONS.REELS,
        VIDEO_COLLECTIONS.REVISIONS,
        VIDEO_COLLECTIONS.EXPORTS,
      ],
    },
  },
  analytics: true,
};

export const readPermissions = combinePermissions()
  .with(kbPlatformPreset)
  .withEnv(['AGENT_REEL_URL', 'AGENT_REEL_TOKEN'])
  .withNetwork({
    fetch: [
      'http://127.0.0.1:*/*',
      'http://localhost:*/*',
      'http://agent-reel:*/*',
    ],
  })
  .withPlatform(platformServices)
  .withQuotas({
    timeoutMs: 60_000,
    memoryMb: 512,
  })
  .build();

export const writePermissions = combinePermissions()
  .with(kbPlatformPreset)
  .withEnv(['AGENT_REEL_URL', 'AGENT_REEL_TOKEN'])
  .withNetwork({
    fetch: [
      'http://127.0.0.1:*/*',
      'http://localhost:*/*',
      'http://agent-reel:*/*',
    ],
  })
  .withPlatform(platformServices)
  .withQuotas({
    timeoutMs: 120_000,
    memoryMb: 512,
  })
  .build();

export const assetImportPermissions = combinePermissions()
  .with(kbPlatformPreset)
  .withEnv(['AGENT_REEL_URL', 'AGENT_REEL_TOKEN'])
  .withFs({
    mode: 'read',
    allow: ['**'],
  })
  .withNetwork({
    fetch: [
      'http://127.0.0.1:*/*',
      'http://localhost:*/*',
      'http://agent-reel:*/*',
    ],
  })
  .withPlatform(platformServices)
  .withQuotas({
    timeoutMs: 60_000,
    memoryMb: 512,
  })
  .build();

export const manifest: ManifestV3 = {
  schema: 'kb.plugin/3',
  id: VIDEO_PLUGIN_ID,
  version: '2.0.0',
  configSection: 'video',

  settings: {
    defaults: { ...DEFAULT_VIDEO_PLUGIN_SETTINGS } as Record<string, unknown>,
    userOverridable: [...VIDEO_USER_OVERRIDABLE_SETTINGS],
    schema: videoSettingsSchema,
  },

  rbac: {
    permissions: [
      {
        id: 'write',
        title: 'Create, edit, pin, and export project video reels',
        defaultGrant: 'developer' as const,
      },
      {
        id: 'manage',
        title: 'Delete video reels and manage project video settings',
        defaultGrant: 'admin' as const,
      },
    ],
  },

  display: {
    name: 'Video',
    description: 'Agents-first release video storyboards, 60 fps live preview, 4D visual frame pinning, and MP4 exports',
    tags: ['video', 'reel', 'storyboard', 'release', 'mcp', 'studio'],
  },

  i18n: {
    locales: ['en', 'ru'],
  },

  platform: {
    requires: [],
    optional: ['cache', 'documentDatabase', 'analytics', 'logger'],
  },

  cli: {
    commands: [
      {
        path: 'video project create',
        category: 'Video',
        describe: 'Create a declarative release video project with starter storyboard scenes',
        operationType: 'mutate' as const,
        requiredPermissions: ['write'],
        handler: './cli/commands/project-create.js#default',
        flags: defineCommandFlags(projectCreateFlags.decl),
        permissions: writePermissions,
      },
      {
        path: 'video project list',
        category: 'Video',
        describe: 'List video reels in the active project',
        operationType: 'read' as const,
        handler: './cli/commands/project-list.js#default',
        flags: defineCommandFlags(projectListFlags.decl),
        permissions: readPermissions,
      },
      {
        path: 'video project get',
        category: 'Video',
        describe: 'Get a video reel storyboard, timeline, frame lint report, and exports',
        operationType: 'read' as const,
        handler: './cli/commands/project-get.js#default',
        flags: defineCommandFlags(projectIdFlags.decl),
        permissions: readPermissions,
      },
      {
        path: 'video script update',
        category: 'Video',
        describe: 'Update script beats and automatically cascade scene durations and captions',
        operationType: 'mutate' as const,
        requiredPermissions: ['write'],
        handler: './cli/commands/script-update.js#default',
        flags: defineCommandFlags(scriptUpdateFlags.decl),
        permissions: writePermissions,
      },
      {
        path: 'video storyboard patch',
        category: 'Video',
        describe: 'Upsert, replace, remove, or reorder storyboard scenes and run frame checks',
        operationType: 'mutate' as const,
        requiredPermissions: ['write'],
        handler: './cli/commands/storyboard-patch.js#default',
        flags: defineCommandFlags(storyboardPatchFlags.decl),
        permissions: writePermissions,
      },
      {
        path: 'video audio set',
        category: 'Video',
        describe: 'Configure procedural or custom background music and auto-ducking',
        operationType: 'mutate' as const,
        requiredPermissions: ['write'],
        handler: './cli/commands/audio-set.js#default',
        flags: defineCommandFlags(audioSetFlags.decl),
        permissions: writePermissions,
      },
      {
        path: 'video assets import',
        category: 'Video',
        describe: 'Attach a magic-verified PNG/JPEG/WebP/WAV/MP3 asset with optional AgentDesk focusRect',
        operationType: 'mutate' as const,
        requiredPermissions: ['write'],
        handler: './cli/commands/assets-import.js#default',
        flags: defineCommandFlags(assetImportFlags.decl),
        permissions: assetImportPermissions,
      },
      {
        path: 'video frames lint',
        category: 'Video',
        describe: 'Run proactive visual & rhythmic QA checks across target aspect ratios',
        operationType: 'analyze' as const,
        handler: './cli/commands/frames-lint.js#default',
        flags: defineCommandFlags(projectIdFlags.decl),
        permissions: readPermissions,
      },
      {
        path: 'video pin inspect',
        category: 'Video',
        describe: 'Inspect a 4D visual frame pin and its hit-tested scene layers',
        operationType: 'read' as const,
        handler: './cli/commands/pin-inspect.js#default',
        flags: defineCommandFlags(pinInspectFlags.decl),
        permissions: readPermissions,
      },
      {
        path: 'video preview open',
        category: 'Video',
        describe: 'Open or update the interactive mini-video-player surface in Studio Agent Chat',
        operationType: 'read' as const,
        handler: './cli/commands/preview-open.js#default',
        flags: defineCommandFlags(previewOpenFlags.decl),
        permissions: readPermissions,
      },
      {
        path: 'video render start',
        category: 'Video',
        describe: 'Start a segment-cached MP4 + SRT export job via agent-reel',
        operationType: 'execute' as const,
        requiredPermissions: ['write'],
        handler: './cli/commands/render-start.js#default',
        flags: defineCommandFlags(renderStartFlags.decl),
        permissions: writePermissions,
      },
      {
        path: 'video revision rollback',
        category: 'Video',
        describe: 'Restore a reel to an earlier immutable revision snapshot',
        operationType: 'mutate' as const,
        requiredPermissions: ['write'],
        handler: './cli/commands/revision-rollback.js#default',
        flags: defineCommandFlags(rollbackFlags.decl),
        permissions: writePermissions,
      },
    ],
  },

  rest: {
    basePath: VIDEO_BASE_PATH,
    routes: [
      {
        method: 'GET',
        path: VIDEO_ROUTES.OVERVIEW,
        handler: './rest/handlers/overview-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'GET',
        path: VIDEO_ROUTES.TEMPLATES,
        handler: './rest/handlers/templates-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'GET',
        path: VIDEO_ROUTES.ENGINE_STATUS,
        handler: './rest/handlers/engine-status-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'GET',
        path: VIDEO_ROUTES.REELS,
        handler: './rest/handlers/reels-list-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'POST',
        path: VIDEO_ROUTES.REELS,
        requiredPermissions: ['write'],
        handler: './rest/handlers/reels-create-handler.js#default',
        permissions: writePermissions,
      },
      {
        method: 'GET',
        path: VIDEO_ROUTES.REEL_DETAIL,
        handler: './rest/handlers/reel-detail-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'DELETE',
        path: VIDEO_ROUTES.REEL_DETAIL,
        requiredPermissions: ['manage'],
        handler: './rest/handlers/reel-delete-handler.js#default',
        permissions: writePermissions,
      },
      {
        method: 'POST',
        path: VIDEO_ROUTES.REEL_SCRIPT,
        requiredPermissions: ['write'],
        handler: './rest/handlers/reel-script-handler.js#default',
        permissions: writePermissions,
      },
      {
        method: 'POST',
        path: VIDEO_ROUTES.REEL_STORYBOARD,
        requiredPermissions: ['write'],
        handler: './rest/handlers/reel-storyboard-handler.js#default',
        permissions: writePermissions,
      },
      {
        method: 'POST',
        path: VIDEO_ROUTES.REEL_AUDIO,
        requiredPermissions: ['write'],
        handler: './rest/handlers/reel-audio-handler.js#default',
        permissions: writePermissions,
      },
      {
        method: 'POST',
        path: VIDEO_ROUTES.REEL_ASSETS,
        requiredPermissions: ['write'],
        handler: './rest/handlers/reel-assets-handler.js#default',
        permissions: assetImportPermissions,
      },
      {
        method: 'GET',
        path: VIDEO_ROUTES.REEL_LINT,
        handler: './rest/handlers/reel-lint-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'POST',
        path: VIDEO_ROUTES.REEL_PINS,
        requiredPermissions: ['write'],
        handler: './rest/handlers/reel-pin-create-handler.js#default',
        permissions: writePermissions,
      },
      {
        method: 'GET',
        path: VIDEO_ROUTES.REEL_PIN_DETAIL,
        handler: './rest/handlers/reel-pin-inspect-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'POST',
        path: VIDEO_ROUTES.REEL_ROLLBACK,
        requiredPermissions: ['write'],
        handler: './rest/handlers/reel-rollback-handler.js#default',
        permissions: writePermissions,
      },
      {
        method: 'GET',
        path: VIDEO_ROUTES.REEL_EXPORTS,
        handler: './rest/handlers/reel-exports-list-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'POST',
        path: VIDEO_ROUTES.REEL_EXPORTS,
        requiredPermissions: ['write'],
        handler: './rest/handlers/reel-export-start-handler.js#default',
        permissions: writePermissions,
      },
      {
        method: 'GET',
        path: VIDEO_ROUTES.REEL_EXPORT_DETAIL,
        handler: './rest/handlers/reel-export-detail-handler.js#default',
        permissions: readPermissions,
      },
      {
        method: 'GET',
        path: VIDEO_ROUTES.REEL_EXPORT_CHUNK,
        handler: './rest/handlers/reel-export-chunk-handler.js#default',
        permissions: readPermissions,
      },
    ],
  },

  studio: {
    version: 2 as const,
    remoteName: 'videoPlugin',
    navigation: { section: 'delivery' as const },
    settings: {
      pageId: 'video.overview',
      query: { view: 'settings' },
    },
    pages: [
      {
        id: 'video.overview',
        title: 'Video',
        icon: 'VideoCameraOutlined',
        route: '/p/video',
        entry: './VideoOverview',
        queryKeys: ['tab', 'reel', 'rev', 'aspect', 'status', 'q', 'view'],
        order: 1,
      },
    ],
    menus: [
      {
        id: 'video',
        label: 'Video',
        icon: 'VideoCameraOutlined',
        target: 'video.overview',
        order: 60,
      },
    ],
    surfaces: [
      {
        id: VIDEO_SURFACE_ID,
        entry: './VideoPlayerSurface',
        placement: 'both',
        propsVersion: VIDEO_SURFACE_PROPS_VERSION,
      },
    ],
  },

  permissions: readPermissions,
};

export default manifest;
