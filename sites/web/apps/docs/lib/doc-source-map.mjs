export const commandSources = Object.freeze({
  'workflow run': { source: 'services/workflow/contracts/src/service-commands.ts' },
  'workflow runs list': { source: 'services/workflow/contracts/src/service-commands.ts' },
  'workflow runs logs': { source: 'services/workflow/contracts/src/service-commands.ts' },
  'workflow runs status': { source: 'services/workflow/contracts/src/service-commands.ts' },
});

export const sourceFragmentSources = Object.freeze({
  nodePolicy: 'package.json',
});

export const errorCatalogSource = 'core/platform/src/error-envelope/errors.catalog.json';

export const cliReferenceSources = Object.freeze([
  'cli/commands/src/commands/system',
  'services/workflow/contracts/src/service-commands.ts',
]);

export const sdkExportSources = Object.freeze([
  {
    name: '@kb-labs/sdk',
    packageJson: 'sdk/sdk/package.json',
    entrypoints: [
      { subpath: '.', source: 'sdk/sdk/src/index.ts' },
      { subpath: './adapters', source: 'sdk/sdk/src/adapters/index.ts' },
    ],
  },
  {
    name: '@kb-labs/platform-client',
    packageJson: 'sdk/platform-client/package.json',
    entrypoints: [
      { subpath: '.', source: 'sdk/platform-client/src/index.ts' },
    ],
  },
]);
