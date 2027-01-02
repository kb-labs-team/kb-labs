import { defineHandler, rethrowForRest, useConfig, type PluginContextV3 } from '@kb-labs/sdk';

interface ReleaseNotesSettings {
  tagPrefix: string;
  draftByDefault: boolean;
}

export interface ReleaseNotesStatusResponse {
  projectCwd: string;
  tagPrefix: string;
  draftByDefault: boolean;
}

export default defineHandler({
  async execute(ctx: PluginContextV3): Promise<ReleaseNotesStatusResponse> {
    try {
      const settings = await useConfig<ReleaseNotesSettings>();
      return {
        projectCwd: ctx.cwd ?? process.cwd(),
        tagPrefix: settings?.tagPrefix ?? 'v',
        draftByDefault: settings?.draftByDefault ?? true,
      };
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
