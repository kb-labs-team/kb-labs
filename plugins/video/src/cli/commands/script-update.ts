import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import { z } from 'zod';
import {
  ScriptBeatSchema,
  buildVideoSurfaceDescriptor,
  computeTimeline,
  generateSrt,
  inspectFrames,
} from '../../contracts/index.js';
import { VideoProductError, updateReelScript } from '../../core/index.js';
import type { scriptUpdateFlags } from './flags.js';
import { formatVideoCliError, resolveCliVideoScope } from './project-get.js';

type ScriptUpdateFlags = z.infer<typeof scriptUpdateFlags.schema>;

const ScriptBeatsArraySchema = z.array(ScriptBeatSchema).min(1).max(60);

export default defineCommand<unknown, CLIInput<ScriptUpdateFlags>, unknown>({
  id: 'video:script:update',
  description: 'Update script beats and automatically cascade scene durations and captions',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<ScriptUpdateFlags>,
    ): Promise<CommandResult> {
      try {
        const scope = await resolveCliVideoScope(ctx, 'write');
        const id = input.flags.id?.trim();
        const rawJson = (input.flags.beatsJson ?? input.flags['beats-json'])?.trim();
        if (!id || !rawJson) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Flags --id and --beats-json (or beatsJson) are required.',
            'Pass --id <reel-slug> --beats-json \'[{"id":"beat-1","sceneId":"s1-hook","text":"..."}]\'.',
            400,
          );
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawJson);
        } catch {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Invalid JSON in --beats-json.',
            'Provide a valid JSON array of { id, sceneId, text } objects.',
            400,
          );
        }

        const beatsRes = ScriptBeatsArraySchema.safeParse(parsedJson);
        if (!beatsRes.success) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            beatsRes.error.message,
            'Each beat must include non-empty id, sceneId, and text fields.',
            400,
          );
        }

        const rawExpectedRev =
          input.flags.expectedRevision ?? input.flags['expected-revision'];
        const expectedRevision =
          rawExpectedRev !== undefined ? Number(rawExpectedRev) : undefined;
        const syncCaptions =
          input.flags.syncCaptions ?? input.flags['sync-captions'] ?? true;

        const reel = await updateReelScript(
          scope,
          id,
          beatsRes.data,
          syncCaptions,
          expectedRevision,
        );

        const timeline = computeTimeline(reel);
        const lint = inspectFrames(reel);
        const srt = generateSrt(reel);
        const kbSurface = buildVideoSurfaceDescriptor(reel, {
          prevRevision: reel.revision > 1 ? reel.revision - 1 : undefined,
          focusSceneId: beatsRes.data[0]?.sceneId,
        });

        if (!input.flags.json && ctx.host === 'cli') {
          ctx.ui?.success?.(
            `Updated script for ${reel.id} -> rev #${reel.revision} (${timeline.totalDurationMs}ms)`,
          );
        }

        return {
          result: {
            reel,
            timeline,
            lint,
            srt,
          },
          meta: { kbSurface },
        };
      } catch (error) {
        return formatVideoCliError(error);
      }
    },
  },
});
