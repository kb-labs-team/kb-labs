import { defineCommand, type PluginContextV3 } from '@kb-labs/sdk';
import { FinopsError } from '../../contracts/index.js';

export function formatFinopsFailure(err: unknown) {
  if (err instanceof FinopsError) {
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
        code: 'FINOPS_INTERNAL_ERROR',
        message,
        hint: 'Check plugins.finops configuration, database adapter, and GitHub token env vars.',
      },
    },
  };
}

export { defineCommand, type PluginContextV3 };
