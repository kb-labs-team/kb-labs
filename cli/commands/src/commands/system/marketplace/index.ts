import {
  defineSystemCommand,
  defineSystemCommandGroup,
  type CommandGroup,
  type FlagSchemaDefinition,
  type SystemCommandContext,
} from '@kb-labs/shared-command-kit';
import type { CommandResult } from '@kb-labs/sdk';
import installHandler from './commands/install.js';
import removeHandler from './commands/remove.js';
import updateHandler from './commands/update.js';
import syncHandler from './commands/sync.js';
import searchHandler from './commands/search.js';
import infoHandler from './commands/info.js';
import listAllHandler from './commands/list.js';
import linkHandler from './commands/link.js';
import unlinkHandler from './commands/unlink.js';
import enableHandler from './commands/enable.js';
import disableHandler from './commands/disable.js';
import doctorHandler from './commands/doctor.js';
import { trustList, trustGrant, trustRevoke } from './commands/trust.js';
import { sourcesList, sourcesAdd, sourcesRemove } from './commands/sources.js';
import { marketplaceSlots } from './commands/slots.js';
import { adapterBind } from './commands/bind.js';
import { adapterUnbind } from './commands/unbind.js';

export { adapterBind, adapterUnbind, marketplaceSlots };

type MarketplaceInput = { argv?: string[]; flags?: Record<string, unknown> };
type MarketplaceHandler = {
  execute(ctx: SystemCommandContext, input: MarketplaceInput): Promise<CommandResult> | CommandResult;
};

function marketplaceCommand(
  name: string,
  description: string,
  flags: FlagSchemaDefinition,
  handler: MarketplaceHandler,
  examples: string[] = [],
) {
  return defineSystemCommand({
    name,
    scope: 'platform',
    jsonTest: { noSafeValidPath: 'This command communicates with the marketplace service.' },
    description,
    category: 'marketplace',
    examples,
    flags,
    async handler(ctx, argv, parsedFlags) {
      return handler.execute(ctx, { argv, flags: parsedFlags });
    },
  });
}

const scopeFlag = {
  type: 'string',
  choices: ['platform', 'project'],
  description: 'Marketplace scope to operate on',
} as const;
const queryScopeFlag = {
  type: 'string',
  choices: ['platform', 'project', 'all'],
  description: 'Marketplace scope to query',
} as const;
const jsonFlag = { type: 'boolean', description: 'Output JSON for automation' } as const;
const kindFlag = {
  type: 'string',
  choices: ['plugin', 'adapter'],
  description: 'Filter results by package kind',
} as const;
const listKindFlag = {
  type: 'string',
  choices: ['all', 'plugin', 'adapter'],
  description: 'Filter installed packages by kind',
} as const;

const marketplaceInstall = marketplaceCommand('install', 'Install package(s)', {
  dev: { type: 'boolean', description: 'Install development dependencies' },
  replace: { type: 'boolean', description: 'Replace an existing local or pinned entry with a local build (local topology only)' },
  'replace-link': { type: 'boolean', description: 'Atomically replace an active local link with an exact Registry release without deleting local source files' },
  'allow-downgrade': { type: 'boolean', description: 'Permit installing a lower valid non-yanked Registry version' },
  'expected-pin-revision': { type: 'string', description: 'Optimistic concurrency pin revision digest for the current installed entry' },
  'approve-permissions': { type: 'boolean', description: 'Explicitly approve expanded permissions (never implied by --yes)' },
  token: { type: 'string', description: 'Marketplace access token', secret: true },
  'dry-run': { type: 'boolean', description: 'Preview without installing' },
  json: jsonFlag,
  scope: scopeFlag,
}, installHandler, [
  'kb marketplace install @kb-labs/commit',
  'kb marketplace install ./my-plugin --scope project',
  'kb marketplace install @alice/demo@1.1.0 --replace-link',
]);

const marketplaceRemove = marketplaceCommand('remove', 'Remove installed package(s)', {
  'dry-run': { type: 'boolean', description: 'Preview without removing' },
  json: jsonFlag,
  scope: scopeFlag,
}, removeHandler, ['kb marketplace remove @kb-labs/commit']);

const marketplaceUpdate = marketplaceCommand('update', 'Update package(s)', {
  'approve-permissions': { type: 'boolean', description: 'Explicitly approve expanded permissions (never implied by --yes)' },
  'dry-run': { type: 'boolean', description: 'Preview without updating' },
  json: jsonFlag,
  scope: scopeFlag,
}, updateHandler);

const marketplaceSync = marketplaceCommand('sync', 'Sync workspace to lock', {
  'auto-enable': { type: 'boolean', description: 'Enable discovered packages automatically' },
  'dry-run': { type: 'boolean', description: 'Preview without updating the lock' },
  json: jsonFlag,
  scope: scopeFlag,
}, syncHandler);

const marketplaceSearch = marketplaceCommand('search', 'Search public Registry packages', {
  kind: kindFlag,
  json: jsonFlag,
}, searchHandler, ['kb marketplace search commit', 'kb marketplace search --kind adapter --json']);

const marketplaceInfo = marketplaceCommand('info', 'Inspect package metadata, trust status, and routes', {
  scope: queryScopeFlag,
  json: jsonFlag,
}, infoHandler, ['kb marketplace info @kb-labs/agents', 'kb marketplace info @kb-labs/agents --json']);

const marketplaceList = marketplaceCommand('list', 'List installed plugins and adapters', {
  scope: queryScopeFlag,
  kind: listKindFlag,
  json: jsonFlag,
}, listAllHandler, ['kb marketplace list', 'kb marketplace list --scope all --kind adapter --json']);

const marketplaceLink = marketplaceCommand('link', 'Link a local package for development', {
  link: { type: 'string', description: 'Path to the local package' },
  external: { type: 'boolean', description: 'Allow live-linking an external path outside the scope root (local topology only)' },
  json: jsonFlag,
  'dry-run': { type: 'boolean', description: 'Preview without linking' },
  scope: scopeFlag,
}, linkHandler, ['kb marketplace link .kb/plugins/my-plugin', 'kb marketplace link ../my-plugin --external']);

const marketplaceUnlink = marketplaceCommand('unlink', 'Remove a local linked package registration', {
  json: jsonFlag,
  'dry-run': { type: 'boolean', description: 'Preview without unlinking' },
  scope: scopeFlag,
}, unlinkHandler, ['kb marketplace unlink @kb-labs/my-plugin']);

const marketplaceEnable = marketplaceCommand('enable', 'Enable a package', {
  'dry-run': { type: 'boolean', description: 'Preview without enabling' },
  json: jsonFlag,
  scope: scopeFlag,
}, enableHandler);

const marketplaceDisable = marketplaceCommand('disable', 'Disable a package', {
  'dry-run': { type: 'boolean', description: 'Preview without disabling' },
  json: jsonFlag,
  scope: scopeFlag,
}, disableHandler);

const marketplaceDoctor = marketplaceCommand('doctor', 'Diagnose marketplace health', {
  json: jsonFlag,
  scope: queryScopeFlag,
}, doctorHandler);

const marketplaceTrustGroup = defineSystemCommandGroup('trust', 'Manage platform-owned package trust grants', [
  marketplaceCommand('list', 'List active trust grants', { json: jsonFlag }, trustList),
  marketplaceCommand('grant', 'Grant trust to a local package', {
    kind: kindFlag,
    scope: scopeFlag,
    'project-id': { type: 'string', description: 'Registered project ID for project-scoped trust grants' },
    version: { type: 'string', description: 'Package version to pin' },
    sha256: { type: 'string', description: 'Artifact SHA-256 digest to pin' },
    source: { type: 'string', description: 'Package source identifier' },
    path: { type: 'string', description: 'Resolved local package path for --dev-path' },
    'dev-path': { type: 'boolean', description: 'Trust a live dev path (--link only, local topology only)' },
    json: jsonFlag,
  }, trustGrant, ['kb marketplace trust grant my-plugin', 'kb marketplace trust grant my-plugin --dev-path']),
  marketplaceCommand('revoke', 'Revoke trust from a package', {
    kind: kindFlag,
    scope: scopeFlag,
    'project-id': { type: 'string', description: 'Registered project ID for project-scoped trust revokes' },
    json: jsonFlag,
  }, trustRevoke),
]);

const tierFlag = {
  type: 'string',
  choices: ['official', 'corporate', 'community'],
  description: 'Registry trust tier',
} as const;
const marketplaceSourcesGroup = defineSystemCommandGroup('sources', 'Manage configured registry sources', [
  marketplaceCommand('list', 'List configured registry sources', { json: jsonFlag }, sourcesList),
  marketplaceCommand('add', 'Add or update a named registry source', {
    name: { type: 'string', description: 'Unique source name' },
    key: { type: 'string', description: 'Ed25519 signing public key' },
    tier: tierFlag,
    token: { type: 'string', description: 'Optional registry auth token', secret: true },
    json: jsonFlag,
  }, sourcesAdd, ['kb marketplace sources add https://registry.acme.example --name acme --key ed25519:...']),
  marketplaceCommand('remove', 'Remove a named registry source', { json: jsonFlag }, sourcesRemove),
]);

export const marketplaceGroup: CommandGroup = {
  ...defineSystemCommandGroup('marketplace', 'Unified marketplace commands for plugins, adapters, trust, and sources', [
    marketplaceSearch,
    marketplaceInfo,
    marketplaceList,
    marketplaceInstall,
    marketplaceUpdate,
    marketplaceRemove,
    marketplaceEnable,
    marketplaceDisable,
    marketplaceSync,
    marketplaceDoctor,
    marketplaceLink,
    marketplaceUnlink,
    marketplaceSlots,
    adapterBind,
    adapterUnbind,
  ]),
  subgroups: [marketplaceTrustGroup, marketplaceSourcesGroup],
};
