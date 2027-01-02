import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import { SessionControls } from '../session-controls.js';
import { DEFAULT_MODEL_SETTINGS, resolveModelSettings } from '../../model-routing.js';
import { describeSession } from '../session-organization.js';
import { validSessionId } from './session-organization-handler.js';
import { effortsForTier, modelCapabilities, validateEffort } from '../model-capabilities.js';
import { assertHumanOperator } from './operator-gate.js';
import { agentSessionNotFound } from './session-errors.js';

async function sessionFor(ctx: PluginContextV3, input: RestInput) {
  const id = validSessionId((input.params as Record<string, unknown> | undefined)?.sessionId);
  const session = await createProjectSessionManager(ctx).getSessionInfo(id);
  if (!session) { throw agentSessionNotFound(id); }
  return session;
}
export const getSettingsHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    const session = await sessionFor(ctx, input);
    return { modelSettings: (await SessionControls.read(ctx.cwd, session.id)).modelSettings ?? DEFAULT_MODEL_SETTINGS };
  },
});
export const saveSettingsHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    assertHumanOperator(ctx);
    const session = await sessionFor(ctx, input);
    const settings = resolveModelSettings((input.body ?? {}) as { tier?: unknown; effort?: unknown });
    if (settings.tier !== 'auto') { await validateEffort(settings.tier, settings.effort); }
    else if (settings.effort !== 'default') {
      const available = await Promise.all((['small', 'medium', 'large'] as const).map(effortsForTier));
      if (!available.some(efforts => efforts.includes(settings.effort))) {
        throw new Error('Reasoning effort is unavailable for the configured models.');
      }
    }
    await SessionControls.saveModelSettings(ctx.cwd, session.id, settings);
    return { session: await describeSession(ctx.cwd, session) };
  },
});
export const capabilitiesHandler = defineHandler({
  async execute() {
    return modelCapabilities();
  },
});
