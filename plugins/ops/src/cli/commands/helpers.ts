import { defineCommand, useAnalytics, type PluginContextV3 } from '@kb-labs/sdk';
import type { CliOverrides } from '../../contracts/config.js';
import { OpsError } from '../../contracts/errors.js';

/** Best-effort analytics tracking helper — never fails command execution. */
export async function trackOpsEvent(
  ctx: PluginContextV3,
  event: string,
  properties?: Record<string, unknown>,
): Promise<void> {
  const analytics = ctx.platform?.analytics ?? (() => {
    try { return useAnalytics(); } catch { return undefined; }
  })();
  if (!analytics) { return; }
  try {
    await analytics.track(event, properties);
  } catch {
    // Analytics must never break Ops commands.
  }
}

export function extractOverrides(flags: Record<string, unknown>): CliOverrides {
  const sshPortRaw = flags['ssh-port'];
  const sshPort = typeof sshPortRaw === 'number' && Number.isFinite(sshPortRaw) ? sshPortRaw : undefined;
  return {
    ...(typeof flags['host'] === 'string' ? { hostId: flags['host'] } : {}),
    ...(typeof flags['ssh-host'] === 'string' ? { sshHost: flags['ssh-host'] } : {}),
    ...(typeof flags['ssh-user'] === 'string' ? { sshUser: flags['ssh-user'] } : {}),
    ...(typeof flags['ssh-key'] === 'string' ? { sshKey: flags['ssh-key'] } : {}),
    ...(sshPort !== undefined ? { sshPort } : {}),
  };
}

export function formatOpsFailure(err: unknown) {
  if (err instanceof OpsError) {
    return {
      exitCode: 1,
      result: { ok: false, error: err.toEnvelope() },
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    exitCode: 1,
    result: {
      ok: false,
      error: {
        code: 'OPS_INTERNAL_ERROR',
        message,
        hint: 'Check ops configuration, SSH connectivity, and platform logs.',
      },
    },
  };
}

export { defineCommand, type PluginContextV3 };
