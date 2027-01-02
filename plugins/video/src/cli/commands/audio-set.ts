import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { z } from 'zod';
import { BgmPresetSchema, buildVideoSurfaceDescriptor } from '../../contracts/index.js';
import { VideoProductError, configureReelAudio } from '../../core/index.js';
import type { audioSetFlags } from './flags.js';
import { formatVideoCliError, resolveCliVideoScope } from './project-get.js';

type AudioSetFlags = z.infer<typeof audioSetFlags.schema>;

function validateDbRange(val: number | undefined, min: number, max: number, flag: string): void {
  if (val !== undefined && (!Number.isFinite(val) || val < min || val > max)) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      `Flag ${flag} must be between ${min} and ${max}.`,
      `Pass a dB value in [${min}, ${max}].`,
      400,
    );
  }
}

function buildAudioCliPatch(flags: AudioSetFlags) {
  const preset = flags.preset !== undefined ? BgmPresetSchema.parse(flags.preset) : undefined;
  const rawVolumeDb = flags.volumeDb ?? flags['volume-db'];
  const rawDuckingDb = flags.duckingDb ?? flags['ducking-db'];
  const volumeDb = rawVolumeDb !== undefined ? Number(rawVolumeDb) : undefined;
  const autoDuckingDb = rawDuckingDb !== undefined ? Number(rawDuckingDb) : undefined;
  validateDbRange(volumeDb, -36, 0, '--volume-db');
  validateDbRange(autoDuckingDb, -24, 0, '--ducking-db');
  return {
    ...(preset !== undefined ? { preset } : {}),
    ...(volumeDb !== undefined ? { volumeDb } : {}),
    ...(autoDuckingDb !== undefined ? { autoDuckingDb } : {}),
    ...(flags.enabled !== undefined ? { enabled: flags.enabled } : {}),
  };
}

export default defineCommand<unknown, CLIInput<AudioSetFlags>, unknown>({
  id: 'video:audio:set',
  description: 'Configure procedural or custom background music and auto-ducking',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<AudioSetFlags>,
    ): Promise<CommandResult> {
      try {
        const scope = await resolveCliVideoScope(ctx, 'write');
        const id = input.flags.id?.trim();
        if (!id) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Flag --id is required.',
            'Pass --id <reel-slug> to configure background audio.',
            400,
          );
        }

        const reel = await configureReelAudio(scope, id, buildAudioCliPatch(input.flags));
        const kbSurface = buildVideoSurfaceDescriptor(reel, {
          prevRevision: reel.revision > 1 ? reel.revision - 1 : undefined,
        });

        if (!input.flags.json && ctx.host === 'cli') {
          ctx.ui?.success?.(
            `Configured audio for ${reel.id} (preset=${reel.audio.bgm.preset}, enabled=${String(reel.audio.bgm.enabled)})`,
          );
        }

        return {
          result: { reel, audio: reel.audio },
          meta: { kbSurface },
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'ZodError') {
          return formatVideoCliError(
            new VideoProductError(
              'KB_RUNTIME_INPUT_INVALID',
              error.message,
              'Use --preset obsidian-pulse, minimal-grid, launch-drive, or custom.',
              400,
            ),
          );
        }
        return formatVideoCliError(error);
      }
    },
  },
});
