import { defineSystemCommandGroup, type CommandGroup } from '@kb-labs/shared-command-kit';
import { quotasStatus } from './status.js';
import { quotasList } from './list.js';
import { quotasSet } from './set.js';
import { quotasPresetApply, quotasPresetGroup } from './preset.js';
import { quotasPricingGroup } from './pricing.js';
import { quotasBoost } from './boost.js';
import { quotasUnset } from './unset.js';
import { quotasResetWindow } from './reset-window.js';
import { quotasReconcile } from './reconcile.js';

export {
  quotasStatus,
  quotasList,
  quotasSet,
  quotasPresetApply,
  quotasPresetGroup,
  quotasPricingGroup,
  quotasBoost,
  quotasUnset,
  quotasResetWindow,
  quotasReconcile,
};

export const quotasGroup: CommandGroup = {
  ...defineSystemCommandGroup('quotas', 'Hierarchical adapter quota and budget commands', [
    quotasStatus,
    quotasList,
    quotasSet,
    quotasBoost,
    quotasUnset,
    quotasResetWindow,
    quotasReconcile,
  ]),
  subgroups: [quotasPresetGroup, quotasPricingGroup],
};
