import { defineHandler, PluginError, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { projectToolApprovals } from '../../core/tools/project-tool-approvals.js';
import { assertAgentCapability, assertHumanOperator } from './operator-gate.js';

function requireReadOperator(ctx: PluginContextV3) {
  assertHumanOperator(ctx);
  assertAgentCapability(ctx, 'run');
}

function requireWriteOperator(ctx: PluginContextV3) {
  assertHumanOperator(ctx);
  assertAgentCapability(ctx, 'shell-exec');
  if (ctx.hostContext?.host !== 'rest' || !ctx.hostContext.canApprove) {
    throw new PluginError(
      'Manage command permissions in Studio as an authorized operator.',
      'KB_AUTH_FORBIDDEN',
      { permission: 'plugin:@kb-labs/agents:shell-exec' },
    );
  }
}

export const listToolApprovals = defineHandler({
  async execute(ctx: PluginContextV3, _input: RestInput) {
    requireReadOperator(ctx);
    return { approvals: await projectToolApprovals(ctx).list() };
  },
});

export const addToolApproval = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    requireWriteOperator(ctx);
    const { command, cwd = '.' } = (input.body ?? {}) as Record<string, unknown>;
    if (ctx.host !== 'rest' || typeof command !== 'string' || typeof cwd !== 'string') {
      throw new PluginError('Enter an exact command and a project-relative directory in Agent settings.', 'KB_RUNTIME_INPUT_INVALID', { reason: 'missing_command_input' });
    }
    return { approval: await projectToolApprovals(ctx).add({ command, cwd }) };
  },
});

export const removeToolApproval = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    requireWriteOperator(ctx);
    const id = (input.params as Record<string, unknown> | undefined)?.id;
    if (typeof id !== 'string' || !id) {
      throw new PluginError('Select a saved project command to remove.', 'KB_RUNTIME_INPUT_INVALID', { reason: 'missing_command_input' });
    }
    return { removed: await projectToolApprovals(ctx).remove(id) };
  },
});
