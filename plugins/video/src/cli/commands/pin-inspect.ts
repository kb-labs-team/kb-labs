import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { z } from 'zod';
import { VideoProductError, inspectReelPin } from '../../core/index.js';
import type { pinInspectFlags } from './flags.js';
import { formatVideoCliError, resolveCliVideoScope } from './project-get.js';

type PinInspectFlags = z.infer<typeof pinInspectFlags.schema>;

export default defineCommand<unknown, CLIInput<PinInspectFlags>, unknown>({
  id: 'video:pin:inspect',
  description: 'Inspect a 4D visual frame pin and its hit-tested scene layers',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<PinInspectFlags>,
    ): Promise<CommandResult> {
      try {
        const scope = await resolveCliVideoScope(ctx, 'access');
        const id = input.flags.id?.trim();
        const pinId = (input.flags.pinId ?? input.flags['pin-id'])?.trim();
        if (!id || !pinId) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Flags --id and --pin-id are required.',
            'Pass --id <reel-slug> --pin-id <pin_id>.',
            400,
          );
        }

        const { pin, scene } = await inspectReelPin(scope, id, pinId);
        if (!input.flags.json && ctx.host === 'cli') {
          ctx.ui?.info?.(
            `Pin ${pin.id} on ${pin.reelId} (rev #${pin.revision}, ${pin.sceneId} @ ${pin.timeMs}ms, topHit=${pin.hitLayers[0]?.id ?? 'stage'})`,
          );
        }

        return {
          pin,
          ...(scene ? { scene } : {}),
        };
      } catch (error) {
        return formatVideoCliError(error);
      }
    },
  },
});
