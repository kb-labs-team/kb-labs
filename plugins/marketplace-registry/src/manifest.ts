import { combinePermissions, kbPlatformPreset } from '@kb-labs/sdk';

const pluginPermissions = combinePermissions()
  .with(kbPlatformPreset)
  .withEnv(['KB_GATEWAY_URL', 'KB_REGISTRY_URL', 'KB_REGISTRY_AUTHOR_HANDLE', 'KB_REGISTRY_TOKEN'])
  .build();

const JSON_FLAG = [{ name: 'json', type: 'boolean', description: 'Emit JSON instead of text' }] as const;
const REGISTRY_FLAGS = [
  { name: 'registry', type: 'string', description: 'Target KB Labs Registry URL (overrides KB_REGISTRY_URL and marketplace.sources)' },
  { name: 'handle', type: 'string', description: 'Author handle for registry requests (overrides KB_REGISTRY_AUTHOR_HANDLE)' },
  ...JSON_FLAG,
] as const;

export const manifest = {
  schema: 'kb.plugin/3' as const,
  id: '@kb-labs/marketplace-registry',
  version: '0.1.0',

  display: {
    name: 'Marketplace Registry',
    description: 'Publish and manage plugins in KB Labs Registry',
    tags: ['marketplace', 'registry', 'publish'],
  },

  i18n: {
    locales: ['en', 'ru'],
  },

  cli: {
    groupMeta: [
      { path: 'hub', describe: 'KB Labs Hub publishing (plugin author tools)' },
      { path: 'hub auth', describe: 'Manage authentication for a KB Labs Registry origin' },
    ],
    commands: [
      {
        path: 'hub publish',
        category: 'Registry',
        operationType: 'mutate' as const,
        describe: 'Publish plugin to KB Labs Registry',
        handler: './commands/publish.js#default',
        flags: REGISTRY_FLAGS,
        permissions: pluginPermissions,
      },
      {
        path: 'hub access add',
        category: 'Registry',
        operationType: 'mutate' as const,
        describe: 'Share a private plugin (--with or --link)',
        handler: './commands/share.js#default',
        flags: REGISTRY_FLAGS,
        permissions: pluginPermissions,
      },
      {
        path: 'hub version remove',
        category: 'Registry',
        operationType: 'mutate' as const,
        describe: 'Remove a specific version (soft-remove — tarball stays, fresh installs blocked)',
        handler: './commands/yank.js#default',
        flags: REGISTRY_FLAGS,
        permissions: pluginPermissions,
      },
      {
        path: 'hub disable',
        category: 'Registry',
        operationType: 'mutate' as const,
        describe: 'Disable a package (deprecate — fresh installs blocked)',
        handler: './commands/deprecate.js#default',
        flags: REGISTRY_FLAGS,
        permissions: pluginPermissions,
      },
      {
        path: 'hub auth login',
        category: 'Registry',
        operationType: 'mutate' as const,
        describe: 'Save an API token for a KB Labs Registry origin (~/.kb/tokens.json)',
        handler: './commands/auth-login.js#default',
        flags: [
          { name: 'registry', type: 'string', description: 'Target KB Labs Registry URL' },
          { name: 'token', type: 'string', description: 'API token secret (prefer --token-stdin or KB_REGISTRY_TOKEN)' },
          { name: 'token-stdin', type: 'boolean', description: 'Read the API token secret from stdin' },
          { name: 'handle', type: 'string', description: 'Default author handle to associate with this registry' },
          { name: 'name', type: 'string', description: 'Optional human-readable label for this token' },
          ...JSON_FLAG,
        ],
        permissions: pluginPermissions,
      },
      {
        path: 'hub auth status',
        category: 'Registry',
        operationType: 'read' as const,
        describe: 'Show saved KB Labs Registry authentication metadata (never prints raw tokens)',
        handler: './commands/auth-status.js#default',
        flags: [
          { name: 'registry', type: 'string', description: 'Show status for this Registry origin only' },
          ...JSON_FLAG,
        ],
        permissions: pluginPermissions,
      },
      {
        path: 'hub auth logout',
        category: 'Registry',
        operationType: 'mutate' as const,
        describe: 'Remove the saved API token for a KB Labs Registry origin',
        handler: './commands/auth-logout.js#default',
        flags: [
          { name: 'registry', type: 'string', description: 'Target KB Labs Registry URL' },
          ...JSON_FLAG,
        ],
        permissions: pluginPermissions,
      },
    ],
  },

  permissions: pluginPermissions,
};
