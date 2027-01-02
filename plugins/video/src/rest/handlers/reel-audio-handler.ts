import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { BgmPresetSchema, type AudioConfig, type BgmPreset } from '../../contracts/index.js';
import { VideoProductError, configureReelAudio } from '../../core/index.js';
import {
  requireParam,
  resolveRestVideoScope,
  rethrowVideoRestError,
} from './overview-handler.js';

interface AudioPatchBody {
  bgm?: Partial<AudioConfig['bgm']>;
  enabled?: boolean;
  preset?: BgmPreset;
  assetId?: string;
  volumeDb?: number;
  bpm?: number;
  fadeInMs?: number;
  fadeOutMs?: number;
  autoDuckingDb?: number;
  voiceoverEnabled?: boolean;
  expectedRevision?: number;
}

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, AudioPatchBody, { id?: string }>,
  ) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'write');
      const id = requireParam(
        input?.params?.id,
        'id',
        'POST /v1/plugins/video/reels/<id>/audio',
      );
      const body = (input?.body ?? {}) as AudioPatchBody;
      const merged = { ...(body.bgm ?? {}), ...body };

      const preset =
        merged.preset !== undefined ? BgmPresetSchema.parse(merged.preset) : undefined;

      if (merged.volumeDb !== undefined && (typeof merged.volumeDb !== 'number' || merged.volumeDb < -36 || merged.volumeDb > 0)) {
        throw new VideoProductError(
          'KB_RUNTIME_INPUT_INVALID',
          'Field "volumeDb" must be between -36 and 0.',
          'Provide a volumeDb number in [-36, 0].',
          400,
        );
      }
      if (
        merged.autoDuckingDb !== undefined &&
        (typeof merged.autoDuckingDb !== 'number' || merged.autoDuckingDb < -24 || merged.autoDuckingDb > 0)
      ) {
        throw new VideoProductError(
          'KB_RUNTIME_INPUT_INVALID',
          'Field "autoDuckingDb" must be between -24 and 0.',
          'Provide an autoDuckingDb number in [-24, 0].',
          400,
        );
      }

      const reel = await configureReelAudio(
        scope,
        id,
        {
          ...(merged.enabled !== undefined ? { enabled: Boolean(merged.enabled) } : {}),
          ...(preset !== undefined ? { preset } : {}),
          ...(merged.assetId !== undefined ? { assetId: String(merged.assetId) } : {}),
          ...(merged.volumeDb !== undefined ? { volumeDb: merged.volumeDb } : {}),
          ...(merged.bpm !== undefined ? { bpm: Number(merged.bpm) } : {}),
          ...(merged.fadeInMs !== undefined ? { fadeInMs: Number(merged.fadeInMs) } : {}),
          ...(merged.fadeOutMs !== undefined ? { fadeOutMs: Number(merged.fadeOutMs) } : {}),
          ...(merged.autoDuckingDb !== undefined ? { autoDuckingDb: merged.autoDuckingDb } : {}),
          ...(body.voiceoverEnabled !== undefined
            ? { voiceoverEnabled: Boolean(body.voiceoverEnabled) }
            : {}),
        },
        body.expectedRevision,
      );

      return {
        reel,
        audio: reel.audio,
      };
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
