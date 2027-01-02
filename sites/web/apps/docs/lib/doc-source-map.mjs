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
  'cli/scaffold/entry/src/commands',
  'services/workflow/contracts/src/service-commands.ts',
]);

export const sdkExportSources = Object.freeze([
  {
    name: '@kb-labs/sdk',
    packageJson: 'sdk/sdk/package.json',
    entrypoints: [
      { subpath: '.', source: 'sdk/sdk/src/index.ts' },
      { subpath: './adapters', source: 'sdk/sdk/src/adapters/index.ts' },
      { subpath: './studio', source: 'sdk/sdk/src/studio/index.ts' },
      { subpath: './studio-build', source: 'sdk/sdk/src/studio-build/index.ts' },
      { subpath: './testing', source: 'sdk/sdk/src/testing/index.ts' },
      { subpath: './errors', source: 'sdk/sdk/src/errors/index.ts' },
      { subpath: './platform', source: 'sdk/sdk/src/platform/index.ts' },
      { subpath: './gateway', source: 'sdk/sdk/src/gateway/index.ts' },
    ],
  },
  {
    name: '@kb-labs/platform-client',
    packageJson: 'sdk/platform-client/package.json',
    entrypoints: [
      { subpath: '.', source: 'sdk/platform-client/src/index.ts' },
    ],
  },
  {
    name: '@kb-labs/sdk-studio-build',
    packageJson: 'sdk/studio-build/package.json',
    entrypoints: [
      { subpath: '.', source: 'sdk/studio-build/src/index.ts' },
    ],
  },
  {
    name: '@kb-labs/sdk-testing',
    packageJson: 'sdk/testing/package.json',
    entrypoints: [
      { subpath: '.', source: 'sdk/testing/src/index.ts' },
    ],
  },
]);
