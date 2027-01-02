import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { z } from 'zod';
import {
  NormalizedRectSchema,
  buildVideoSurfaceDescriptor,
  type NormalizedRect,
} from '../../contracts/index.js';
import { VideoProductError, importReelAsset } from '../../core/index.js';
import type { assetImportFlags } from './flags.js';
import { formatVideoCliError, resolveCliVideoScope } from './project-get.js';

type AssetImportFlags = z.infer<typeof assetImportFlags.schema>;

export default defineCommand<unknown, CLIInput<AssetImportFlags>, unknown>({
  id: 'video:assets:import',
  description: 'Attach a magic-verified PNG/JPEG/WebP/WAV/MP3 asset with optional AgentDesk focusRect',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<AssetImportFlags>,
    ): Promise<CommandResult> {
      try {
        const scope = await resolveCliVideoScope(ctx, 'write');
        const id = input.flags.id?.trim();
        const label = input.flags.label?.trim();
        if (!id || !label) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Flags --id and --label are required.',
            'Pass --id <reel-slug> --label "<Label>" along with --base64 or --file.',
            400,
          );
        }

        let focusRect: NormalizedRect | undefined;
        const rawFocusRect = (input.flags.focusRect ?? input.flags['focus-rect'])?.trim();
        if (rawFocusRect) {
          let rawRect: unknown;
          try {
            rawRect = JSON.parse(rawFocusRect);
          } catch {
            throw new VideoProductError(
              'KB_RUNTIME_INPUT_INVALID',
              'Invalid JSON in --focus-rect.',
              'Pass normalized coordinates JSON such as \'{"x":0.1,"y":0.2,"w":0.6,"h":0.4}\'.',
              400,
            );
          }
          const parsedRect = NormalizedRectSchema.safeParse(rawRect);
          if (!parsedRect.success) {
            throw new VideoProductError(
              'KB_RUNTIME_INPUT_INVALID',
              parsedRect.error.message,
              'Ensure x, y, w, h are normalized numbers in [0, 1].',
              400,
            );
          }
          focusRect = parsedRect.data;
        }

        const explicitAssetId = (input.flags.assetId ?? input.flags['asset-id'])?.trim();
        const { reel, asset } = await importReelAsset(scope, id, {
          ...(explicitAssetId ? { id: explicitAssetId } : {}),
          label,
          ...(input.flags.base64 ? { base64Data: input.flags.base64 } : {}),
          ...(input.flags.file ? { localFilePath: input.flags.file } : {}),
          ...(focusRect ? { focusRect } : {}),
        });

        const kbSurface = buildVideoSurfaceDescriptor(reel, {
          prevRevision: reel.revision > 1 ? reel.revision - 1 : undefined,
        });

        if (!input.flags.json && ctx.host === 'cli') {
          ctx.ui?.success?.(
            `Imported ${asset.kind} asset ${asset.id} (${asset.mimeType}, ${asset.byteSize} bytes) into ${reel.id}`,
          );
        }

        return {
          result: { reel, asset },
          meta: { kbSurface },
        };
      } catch (error) {
        return formatVideoCliError(error);
      }
    },
  },
});
