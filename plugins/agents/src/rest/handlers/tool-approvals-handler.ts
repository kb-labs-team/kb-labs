import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { projectToolApprovals } from '../../core/tools/project-tool-approvals.js';
import { assertHumanOperator } from './operator-gate.js';

function requireOperator(ctx: PluginContextV3) {
  assertHumanOperator(ctx);
  if (ctx.hostContext?.host !== 'rest' || !ctx.hostContext.canApprove) {
    throw new Error('Manage command permissions in Studio as an authorized operator.');
  }
}

export const listToolApprovals = defineHandler({
  async execute(ctx: PluginContextV3, _input: RestInput) {
    return { approvals: await projectToolApprovals(ctx).list() };
  },
});

export const addToolApproval = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    requireOperator(ctx);
    const { command, cwd = '.' } = (input.body ?? {}) as Record<string, unknown>;
    if (ctx.host !== 'rest' || typeof command !== 'string' || typeof cwd !== 'string') {
      throw new Error('Enter an exact command and a project-relative directory in Agent settings.');
    }
    return { approval: await projectToolApprovals(ctx).add({ command, cwd }) };
  },
});

export const removeToolApproval = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    requireOperator(ctx);
    const id = (input.params as Record<string, unknown> | undefined)?.id;
    if (typeof id !== 'string' || !id) { throw new Error('Select a saved project command to remove.'); }
    return { removed: await projectToolApprovals(ctx).remove(id) };
  },
});
