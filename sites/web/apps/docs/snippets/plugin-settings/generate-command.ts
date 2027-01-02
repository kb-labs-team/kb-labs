import { defineCommand, defineManifest, useConfig } from '@kb-labs/sdk';

interface ReleaseNotesSettings {
  tagPrefix: string;
  draftByDefault: boolean;
}

export const generateCommand = defineCommand({
  id: 'release-notes:generate',
  description: 'Generate release notes from recent commits',
  handler: {
    async execute(ctx) {
      const settings = await useConfig<ReleaseNotesSettings>();
      ctx.ui.info(`Using prefix "${settings?.tagPrefix ?? 'v'}" (draft=${settings?.draftByDefault ?? true})`);
      return { exitCode: 0 };
    },
  },
});

export const manifest = defineManifest({
  schema: 'kb.plugin/3',
  id: '@acme/release-notes',
  version: '0.1.0',
  settings: {
    schema: {
      type: 'object',
      properties: {
        tagPrefix: { type: 'string', default: 'v' },
        draftByDefault: { type: 'boolean', default: true },
      },
      additionalProperties: false,
    },
    userOverridable: ['draftByDefault'],
  },
  cli: {
    commands: [
      {
        path: 'release-notes generate',
        describe: 'Generate release notes from recent commits',
        handler: './dist/cli/commands/generate.js#generateCommand',
        operationType: 'read',
        examples: ['kb release-notes generate'],
      },
    ],
  },
});
