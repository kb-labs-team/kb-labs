import {
  combinePermissions,
  defineCommandFlags,
  kbPlatformPreset,
  type ManifestV3,
} from '@kb-labs/sdk';
import {
  PREVIEW_BASE_PATH,
  PREVIEW_CACHE_PREFIX,
  PREVIEW_ROUTES,
} from './contracts/index.js';
import {
  previewListFlags,
  previewStartFlags,
  previewStopFlags,
} from './commands/flags.js';

const pluginPermissions = combinePermissions()
  .with(kbPlatformPreset)
  .withFs({
    mode: 'readWrite',
    allow: ['.kb/preview', '.kb/preview/**'],
  })
  .withPlatform({
    cache: [PREVIEW_CACHE_PREFIX],
  })
  .withQuotas({
    timeoutMs: 30_000,
    memoryMb: 128,
  })
  .build();

export const manifest: ManifestV3 = {
  schema: 'kb.plugin/3',
  id: '@kb-labs/preview',
  version: '0.1.0',

  display: {
    name: 'Preview',
    description: 'Expose loopback development services on temporary preview URLs',
    tags: ['preview', 'tunnel', 'delivery', 'mcp'],
  },

  i18n: {
    locales: ['en', 'ru'],
  },

  configSection: 'preview',

  platform: {
    optional: ['cache', 'logger'],
  },

  cli: {
    groupMeta: [
      { path: 'preview', describe: 'Manage temporary preview URLs for local project ports' },
    ],
    commands: [
      {
        path: 'preview start',
        category: 'Preview',
        describe: 'Start a temporary preview URL for a loopback port',
        operationType: 'execute' as const,
        handler: './commands/start.js#default',
        workspace: 'none',
        flags: defineCommandFlags(previewStartFlags.schema),
        examples: [
          'kb preview start --port=3000',
          'kb preview start --port=5173 --ttl=120 --name=web',
          'kb preview start --port=8080 --json',
        ],
      },
      {
        path: 'preview list',
        category: 'Preview',
        describe: 'List preview URLs for the active project',
        operationType: 'read' as const,
        handler: './commands/list.js#default',
        workspace: 'none',
        flags: defineCommandFlags(previewListFlags.schema),
        examples: [
          'kb preview list',
          'kb preview list --json',
        ],
      },
      {
        path: 'preview stop',
        category: 'Preview',
        describe: 'Stop an active preview URL by ID',
        operationType: 'mutate' as const,
        handler: './commands/stop.js#default',
        workspace: 'none',
        flags: defineCommandFlags(previewStopFlags.schema),
        examples: [
          'kb preview stop --id=prev_abc123',
          'kb preview stop --id=prev_abc123 --json',
        ],
      },
    ],
  },

  rest: {
    basePath: PREVIEW_BASE_PATH,
    routes: [
      {
        method: 'POST',
        path: PREVIEW_ROUTES.TUNNELS,
        description: 'Start a temporary preview URL for a loopback port',
        handler: './rest/start.js#default',
        workspace: 'none',
      },
      {
        method: 'GET',
        path: PREVIEW_ROUTES.TUNNELS,
        description: 'List preview URLs for the active project',
        handler: './rest/list.js#default',
        workspace: 'none',
      },
      {
        method: 'DELETE',
        path: PREVIEW_ROUTES.TUNNEL_BY_ID,
        description: 'Stop an active preview URL by ID',
        handler: './rest/stop.js#default',
        workspace: 'none',
      },
    ],
  },

  workflows: {
    handlers: [
      {
        id: 'preview-start',
        describe: 'Start a temporary preview URL for a loopback port',
        handler: './workflows/start.js#default',
        workspace: 'none',
      },
      {
        id: 'preview-stop',
        describe: 'Stop an active preview URL by ID',
        handler: './workflows/stop.js#default',
        workspace: 'none',
      },
    ],
  },

  studio: {
    version: 2 as const,
    remoteName: 'previewPlugin',
    navigation: { section: 'delivery' as const },
    pages: [
      {
        id: 'preview.overview',
        title: 'Preview',
        icon: 'LinkOutlined',
        route: '/p/preview',
        entry: './PreviewPage',
        order: 20,
      },
    ],
    menus: [
      {
        id: 'preview',
        label: 'Preview',
        icon: 'LinkOutlined',
        target: 'preview.overview',
        order: 60,
      },
    ],
  },

  permissions: pluginPermissions,
};

export default manifest;
