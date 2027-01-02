import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { z } from 'zod';
import {
  AspectRatioSchema,
  AudioConfigSchema,
  ScriptBeatSchema,
  ThemeModeSchema,
  buildVideoSurfaceDescriptor,
  computeTimeline,
  generateSrt,
  inspectFrames,
  type AspectRatio,
  type AudioConfig,
  type ScriptBeat,
  type ThemeMode,
} from '../../contracts/index.js';
import { VideoProductError, createProjectReel } from '../../core/index.js';
import { resolveRestVideoScope, rethrowVideoRestError } from './overview-handler.js';

interface CreateReelBody {
  id?: string;
  title?: string;
  brief?: string;
  fps?: number;
  defaultAspect?: AspectRatio;
  targets?: AspectRatio[];
  theme?: ThemeMode;
  script?: ScriptBeat[];
  scenes?: unknown[];
  audio?: Partial<AudioConfig>;
}

const TargetsSchema = z.array(AspectRatioSchema).min(1).max(3);
const ScriptSchema = z.array(ScriptBeatSchema).max(60);

function parseOptionalReelFields(body: CreateReelBody) {
  return {
    ...(body.fps ? { fps: body.fps as 30 | 60 } : {}),
    ...(body.defaultAspect !== undefined
      ? { defaultAspect: AspectRatioSchema.parse(body.defaultAspect) }
      : {}),
    ...(body.targets !== undefined ? { targets: TargetsSchema.parse(body.targets) } : {}),
    ...(body.theme !== undefined ? { theme: ThemeModeSchema.parse(body.theme) } : {}),
    ...(body.script !== undefined ? { script: ScriptSchema.parse(body.script) } : {}),
    ...(body.scenes ? { scenes: body.scenes } : {}),
    ...(body.audio !== undefined ? { audio: AudioConfigSchema.parse(body.audio) } : {}),
  };
}

function parseCreateReelBody(body: CreateReelBody) {
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!id || !title) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      'Fields "id" and "title" are required.',
      'POST /v1/plugins/video/reels with { "id": "<slug>", "title": "<Title>" }.',
      400,
    );
  }
  if (body.fps !== undefined && body.fps !== 30 && body.fps !== 60) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      'Field "fps" must be 30 or 60.',
      'Set fps to 30 or 60.',
      400,
    );
  }
  if (body.scenes !== undefined && !Array.isArray(body.scenes)) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      'Field "scenes" must be an array of declarative SceneSpec objects.',
      'Use declarative scene templates; raw HTML is forbidden.',
      400,
    );
  }

  const brief = typeof body.brief === 'string' && body.brief.trim() ? body.brief.trim() : title;
  return {
    id,
    title,
    brief,
    ...parseOptionalReelFields(body),
  };
}

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<unknown, CreateReelBody>) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'write');
      const createInput = parseCreateReelBody((input?.body ?? {}) as CreateReelBody);
      const reel = await createProjectReel(scope, createInput);

      return {
        reel,
        timeline: computeTimeline(reel),
        lint: inspectFrames(reel),
        srt: generateSrt(reel),
        kbSurface: buildVideoSurfaceDescriptor(reel),
      };
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
