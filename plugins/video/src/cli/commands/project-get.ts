import {
  defineCommand,
  useConfig,
  type CLIInput,
  type CommandFailure,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { z } from 'zod';
import {
  VIDEO_RBAC_PERMISSIONS,
  type VideoPluginSettings,
} from '../../contracts/index.js';
import {
  VideoProductError,
  buildReelDetailBundle,
  resolveVideoScope,
  type VideoExecutionScope,
} from '../../core/index.js';
import type { projectIdFlags } from './flags.js';

type ProjectIdFlags = z.infer<typeof projectIdFlags.schema>;

export type VideoRequiredTier = 'access' | 'write' | 'manage';

function isSecuredExecutionContext(ctx: PluginCommandContextV3): boolean {
  const record = ctx as unknown as Record<string, unknown>;
  if (record.mode === 'secured' || record.runtimeMode === 'secured') {
    return true;
  }
  const hostCtx = ctx.hostContext as unknown as Record<string, unknown> | undefined;
  return hostCtx?.securedMode === true;
}

function hasAnyCallerPermission(
  caller: NonNullable<PluginCommandContextV3['caller']>,
  slugs: readonly string[],
): boolean {
  return slugs.some((slug) => caller.hasPermission(slug));
}

export function assertVideoCallerAccess(
  ctx: PluginCommandContextV3,
  tier: VideoRequiredTier,
): void {
  if (!isSecuredExecutionContext(ctx)) {
    return;
  }

  const caller = ctx.caller;
  if (!caller || caller.authenticated === false) {
    throw new VideoProductError(
      'KB_AUTH_REQUIRED',
      'Authentication is required to access video resources.',
      'Sign in to Studio or provide a valid project access token.',
      401,
    );
  }
  if (typeof caller.hasPermission !== 'function') {
    throw new VideoProductError(
      'KB_AUTH_FORBIDDEN',
      'Caller permission checker is unavailable.',
      'Ensure secured runtime provides a materialized caller context.',
      403,
    );
  }

  if (!hasAnyCallerPermission(caller, ['access', VIDEO_RBAC_PERMISSIONS.ACCESS])) {
    throw new VideoProductError(
      'KB_AUTH_FORBIDDEN',
      `Missing permission ${VIDEO_RBAC_PERMISSIONS.ACCESS}.`,
      'Request project viewer access or higher from a project administrator.',
      403,
    );
  }

  if (tier === 'write') {
    const writeSlugs = [
      'write',
      VIDEO_RBAC_PERMISSIONS.WRITE,
      'manage',
      VIDEO_RBAC_PERMISSIONS.MANAGE,
    ];
    if (!hasAnyCallerPermission(caller, writeSlugs)) {
      throw new VideoProductError(
        'KB_AUTH_FORBIDDEN',
        `Missing permission ${VIDEO_RBAC_PERMISSIONS.WRITE}.`,
        'Ask a project administrator for developer or admin role to modify video reels.',
        403,
      );
    }
  } else if (tier === 'manage' && !hasAnyCallerPermission(caller, ['manage', VIDEO_RBAC_PERMISSIONS.MANAGE])) {
    throw new VideoProductError(
      'KB_AUTH_FORBIDDEN',
      `Missing permission ${VIDEO_RBAC_PERMISSIONS.MANAGE}.`,
      'Only project administrators can delete video reels or manage engine settings.',
      403,
    );
  }
}

export async function resolveCliVideoScope(
  ctx: PluginCommandContextV3,
  tier: VideoRequiredTier = 'access',
): Promise<VideoExecutionScope> {
  assertVideoCallerAccess(ctx, tier);
  const runtimeConfig = await useConfig<Partial<VideoPluginSettings>>();
  const mode = isSecuredExecutionContext(ctx) ? 'secured' : 'local';
  const projectId = (ctx as unknown as { projectId?: string }).projectId;
  const scopeCtx = {
    tenantId: ctx.tenantId,
    cwd: ctx.cwd,
    platform: ctx.platform,
    caller: ctx.caller,
    mode,
    runtimeMode: mode,
    ...(projectId ? { projectId } : {}),
  } as unknown as Parameters<typeof resolveVideoScope>[0];
  return resolveVideoScope(scopeCtx, runtimeConfig);
}

export function normalizeErrorDetails(
  details?: Record<string, unknown>,
): Record<string, string> | undefined {
  if (!details) {
    return undefined;
  }
  const entries = Object.entries(details).filter(([, v]) => v !== undefined);
  if (entries.length === 0) {
    return undefined;
  }
  return Object.fromEntries(
    entries.map(([k, v]) => [k, typeof v === 'string' ? v : String(v)]),
  );
}

export function formatVideoCliError(error: unknown): CommandFailure {
  if (error instanceof VideoProductError) {
    const details = normalizeErrorDetails(error.details);
    return {
      ok: false,
      error: {
        code: error.code as CommandFailure['error']['code'],
        message: error.message,
        hint: error.hint,
        ...(details ? { details } : {}),
      } as CommandFailure['error'],
    };
  }
  throw error;
}

export default defineCommand<unknown, CLIInput<ProjectIdFlags>, unknown>({
  id: 'video:project:get',
  description: 'Get a video reel storyboard, timeline, frame lint report, and exports',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<ProjectIdFlags>,
    ): Promise<CommandResult> {
      try {
        const scope = await resolveCliVideoScope(ctx, 'access');
        const id = input.flags.id?.trim();
        if (!id) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Flag --id is required.',
            'Pass --id <reel-slug> to inspect a video reel.',
            400,
          );
        }
        const revision = input.flags.revision !== undefined ? Number(input.flags.revision) : undefined;
        if (revision !== undefined && (!Number.isInteger(revision) || revision < 1)) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Flag --revision must be a positive integer.',
            'Pass a valid revision number such as --revision 1.',
            400,
          );
        }

        const bundle = await buildReelDetailBundle(scope, id, revision);
        if (!input.flags.json && ctx.host === 'cli') {
          ctx.ui?.info?.(
            `${bundle.reel.title} (${bundle.reel.id}) — rev #${bundle.reel.revision}, ${bundle.timeline.scenes.length} scenes, ${bundle.timeline.totalDurationMs}ms`,
          );
        }
        return bundle;
      } catch (error) {
        return formatVideoCliError(error);
      }
    },
  },
});
