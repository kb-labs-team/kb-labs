import type { PackedTool } from '../../contracts/tool-pack.js';
import { redactToolSecrets } from '../../contracts/tool-secrets.js';

const states = ['pending', 'in_progress', 'completed'];
const maxItems = 6;
const maxLength = 180;

/** A public checklist for this execution only. No filesystem or session task mutations. */
export const runPlanTool: PackedTool = {
  readOnly: true,
  capability: 'planning',
  concurrencySafe: false,
  definition: {type: 'function', function: {
    name: 'update_plan',
    description: 'Replace the short checklist for this run when multiple outcomes are hard to track. Use observable steps, at most one in_progress. No private reasoning. This does not execute or verify work.',
    parameters: {type: 'object', required: ['plan'], properties: {
      plan: {type: 'array', minItems: 1, maxItems, items: {
        type: 'object', required: ['step', 'status'], properties: {
          step: {type: 'string', maxLength},
          status: {type: 'string', enum: states},
        },
      }},
    }},
  }},
  async execute({plan}) {
    if (!Array.isArray(plan) || !plan.length || plan.length > maxItems) {
      return {success: false, error: 'Supply 1 to 6 checklist items in plan.'};
    }
    const lines: string[] = [];
    let active = false;
    for (const item of plan) {
      if (!item || typeof item.step !== 'string' || !item.step.trim() || item.step.length > maxLength ||
          /[\r\n]/.test(item.step) || !states.includes(item.status)) {
        return {success: false, error: 'Each item needs a short single-line step and status pending, in_progress or completed.'};
      }
      if (item.status === 'in_progress') {
        if (active) {return {success: false, error: 'Keep at most one step in_progress.'};}
        active = true;
      }
      lines.push(`- [${item.status}] ${redactToolSecrets(item.step.trim())}`);
    }
    return {success: true, output: 'Checklist updated. Continue the next authorized action.',
      metadata: {runChecklist: lines.join('\n')}};
  },
};
