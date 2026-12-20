import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { OpsError } from '../../contracts/errors.js';
import { collectAll } from '../../core/service.js';

interface Body {
  mode?: string;
  hostId?: string;
}

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<never, Body, never>) {
    const rawMode = input.body?.mode ?? 'fast';
    if (rawMode !== 'fast' && rawMode !== 'slow') {
      throw new OpsError(
        'OPS_INVALID_INPUT',
        `Invalid mode value: "${String(rawMode)}".`,
        'Use mode "fast" or "slow".',
      );
    }
    return collectAll(ctx, {
      mode: rawMode,
      hostId: input.body?.hostId,
    });
  },
});
