import {
  defineHandler,
  rethrowForRest,
  useConfig,
  type PluginContextV3,
} from '@kb-labs/sdk';
import {
  VIDEO_RBAC_PERMISSIONS,
  computeTimeline,
  inspectFrames,
  type ExportRecord,
  type ReelProject,
  type VideoPluginSettings,
} from '../../contracts/index.js';
import {
  SCENE_TEMPLATES_CATALOG,
  VideoProductError,
  listProjectReels,
  listReelExports,
  probeVideoEngine,
  refreshReelExportStatus,
  resolveVideoScope,
  type VideoExecutionScope,
} from '../../core/index.js';

export type RestRequiredTier = 'access' | 'write' | 'manage';

export interface ReelOverviewSummary {
  sceneCount: number;
  totalDurationMs: number;
  lintErrors: number;
  lintWarnings: number;
  readyExports: number;
}

export type EnrichedReelOverviewItem = ReelProject & {
  summary: ReelOverviewSummary;
  exports: ExportRecord[];
};

function isSecuredRestContext(ctx: PluginContextV3): boolean {
  const rec = ctx as unknown as Record<string, unknown>;
  if (rec.mode === 'secured' || rec.runtimeMode === 'secured') {
    return true;
  }
  const hostCtx = ctx.hostContext as unknown as Record<string, unknown> | undefined;
  return hostCtx?.securedMode === true;
}

function hasAnyRestPermission(
  caller: NonNullable<PluginContextV3['caller']>,
  slugs: readonly string[],
): boolean {
  return slugs.some((slug) => caller.hasPermission(slug));
}

export function assertRestCallerAccess(
  ctx: PluginContextV3,
  tier: RestRequiredTier,
): void {
  if (!isSecuredRestContext(ctx)) {
    return;
  }

  const caller = ctx.caller;
  if (!caller || caller.authenticated === false) {
    throw new VideoProductError(
      'KB_AUTH_REQUIRED',
      'Authentication is required.',
      'Sign in to Studio or pass a valid Bearer token.',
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

  if (!hasAnyRestPermission(caller, ['access', VIDEO_RBAC_PERMISSIONS.ACCESS])) {
    throw new VideoProductError(
      'KB_AUTH_FORBIDDEN',
      `Missing permission ${VIDEO_RBAC_PERMISSIONS.ACCESS}.`,
      'Request viewer access to this project.',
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
    if (!hasAnyRestPermission(caller, writeSlugs)) {
      throw new VideoProductError(
        'KB_AUTH_FORBIDDEN',
        `Missing permission ${VIDEO_RBAC_PERMISSIONS.WRITE}.`,
        'Developer or project-admin role is required to create or modify video reels.',
        403,
      );
    }
  } else if (tier === 'manage' && !hasAnyRestPermission(caller, ['manage', VIDEO_RBAC_PERMISSIONS.MANAGE])) {
    throw new VideoProductError(
      'KB_AUTH_FORBIDDEN',
      `Missing permission ${VIDEO_RBAC_PERMISSIONS.MANAGE}.`,
      'Project-admin role is required to delete video reels or change project settings.',
      403,
    );
  }
}

export async function resolveRestVideoScope(
  ctx: PluginContextV3,
  tier: RestRequiredTier = 'access',
): Promise<VideoExecutionScope> {
  assertRestCallerAccess(ctx, tier);
  const runtimeConfig = await useConfig<Partial<VideoPluginSettings>>();
  const mode = isSecuredRestContext(ctx) ? 'secured' : 'local';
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

export function requireParam(raw: string | undefined, paramName: string, routeHint: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      `Route parameter "${paramName}" is required.`,
      `Request ${routeHint}.`,
      400,
    );
  }
  return trimmed;
}

export async function enrichReelForOverview(
  scope: VideoExecutionScope,
  reel: ReelProject,
): Promise<EnrichedReelOverviewItem> {
  const timeline = computeTimeline(reel);
  const lint = inspectFrames(reel);
  const rawExports = await listReelExports(scope, reel.id);
  const exports = await Promise.all(
    rawExports.slice(0, 8).map((e) =>
      refreshReelExportStatus(scope, reel.id, e.id).catch(() => e),
    ),
  );
  const readyExports = exports.filter((e) => e.status === 'ready').length;
  return {
    ...reel,
    summary: {
      sceneCount: reel.scenes.length,
      totalDurationMs: timeline.totalDurationMs,
      lintErrors: lint.errorCount,
      lintWarnings: lint.warningCount,
      readyExports,
    },
    exports,
  };
}

export function rethrowVideoRestError(error: unknown): never {
  if (error instanceof VideoProductError) {
    const normalizedDetails = error.details
      ? Object.fromEntries(
          Object.entries(error.details)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, typeof v === 'string' ? v : String(v)]),
        )
      : undefined;
    const normalized = new VideoProductError(
      error.code,
      error.message,
      error.hint,
      error.statusCode,
      normalizedDetails && Object.keys(normalizedDetails).length > 0
        ? normalizedDetails
        : undefined,
    );
    rethrowForRest(normalized);
  }
  if (error instanceof Error && error.name === 'ZodError') {
    rethrowForRest(
      new VideoProductError(
        'KB_RUNTIME_INPUT_INVALID',
        error.message,
        'Check request fields against the kb.video-project/1 schema.',
        400,
      ),
    );
  }
  rethrowForRest(error);
}

export default defineHandler({
  async execute(ctx: PluginContextV3) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'access');
      const [rawReels, engine] = await Promise.all([
        listProjectReels(scope),
        probeVideoEngine(scope),
      ]);

      const reels = await Promise.all(
        rawReels.map((reel) => enrichReelForOverview(scope, reel)),
      );

      const readyExports = reels.reduce((sum, r) => sum + r.summary.readyExports, 0);
      const lintIssues = reels.reduce(
        (sum, r) => sum + r.summary.lintErrors + r.summary.lintWarnings,
        0,
      );

      return {
        reels,
        metrics: {
          totalReels: reels.length,
          readyExports,
          lintIssues,
        },
        engine,
        templates: SCENE_TEMPLATES_CATALOG,
      };
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
