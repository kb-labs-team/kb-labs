/**
 * `kb quotas preset apply <monitor-only|balanced-team|strict-sandbox> [--dry-run] [--json]`
 *
 * Previews (`POST /api/v1/admin/quotas/presets/:id/preview`) or applies
 * (`POST /api/v1/admin/quotas/presets/:id`) a concrete quota preset.
 */

import { QUOTA_PRESETS, type QuotaMetric, type QuotaMode, type QuotaPresetId, type QuotaScopeType, type QuotaWindow } from '@kb-labs/core-platform';
import { defineSystemCommand, defineSystemCommandGroup, type CommandGroup, type CommandResult } from '@kb-labs/shared-command-kit';
import { createQuotasClient, failInvalidInput, rethrowQuotasError } from './http.js';
import { formatDualUnit } from './units.js';

const PRESET_IDS: readonly QuotaPresetId[] = ['monitor-only', 'balanced-team', 'strict-sandbox'];

function isPresetId(value: string): value is QuotaPresetId {
  return (PRESET_IDS as readonly string[]).includes(value);
}

type PresetApplyFlags = {
  'dry-run': { type: 'boolean'; description: string };
  json: { type: 'boolean'; description: string };
};

export interface PresetDiffEntry {
  scopeType: QuotaScopeType;
  metric: QuotaMetric;
  window: QuotaWindow;
  mode: QuotaMode;
  limitCanonical: string;
  action?: string;
}

export interface PresetApplyResponse {
  presetId: QuotaPresetId;
  dryRun?: boolean;
  policyRevision?: number;
  changes?: PresetDiffEntry[];
  policies?: PresetDiffEntry[];
}

type PresetApplyResult = CommandResult & PresetApplyResponse;

export const quotasPresetApply = defineSystemCommand<PresetApplyFlags, PresetApplyResult>({
  name: 'apply',
  scope: 'platform',
  jsonTest: { noSafeValidPath: 'Previews or applies quota presets on the Gateway.' },
  description: 'Preview or apply a quota preset',
  longDescription:
    'Applies one of the concrete ADR-0076 presets (monitor-only, balanced-team, strict-sandbox). ' +
    'Pass --dry-run to preview policy diffs via POST .../presets/:id/preview without mutating state.',
  category: 'quotas',
  examples: [
    'kb quotas preset apply balanced-team --dry-run',
    'kb quotas preset apply balanced-team',
    'kb quotas preset apply strict-sandbox --json',
  ],
  flags: {
    'dry-run': { type: 'boolean', description: 'Preview preset changes without applying' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(ctx, argv, flags) {
    const presetArg = argv[0];
    if (!presetArg || !isPresetId(presetArg)) {
      failInvalidInput(
        presetArg ? `Unknown preset "${presetArg}".` : 'Preset ID is required.',
        `Choose one of: ${PRESET_IDS.join(', ')}.`,
      );
    }
    const presetId = presetArg;
    const dryRun = Boolean(flags['dry-run']);
    const suffix = dryRun ? '/preview' : '';
    const client = await createQuotasClient(ctx);
    let data: PresetApplyResponse;
    try {
      data = await client.request<PresetApplyResponse>(
        `/api/v1/admin/quotas/presets/${encodeURIComponent(presetId)}${suffix}`,
        {
          method: 'POST',
          operation: dryRun ? 'Quota preset preview' : 'Quota preset apply',
        },
      );
    } catch (error) {
      rethrowQuotasError(error, client.gateway.gatewayUrl, 'Ensure you have an interactive session with `quotas:write` permission.');
    }

    if (!flags.json) {
      const preset = QUOTA_PRESETS[presetId];
      const heading = dryRun ? `Preview preset: ${preset.label} (${presetId})` : `Applied preset: ${preset.label} (${presetId})`;
      const revSuffix = data.policyRevision !== undefined ? ` — revision ${data.policyRevision}` : '';
      ctx.ui?.write?.(`${heading}${revSuffix}\n`);
      const rows = data.changes ?? data.policies ?? [];
      for (const row of rows) {
        const prefix = row.action ? `[${row.action}] ` : '';
        ctx.ui?.write?.(
          `  ${prefix}${row.scopeType} · ${row.metric} (${row.window}, ${row.mode}): ${formatDualUnit(row.limitCanonical, row.metric)}\n`,
        );
      }
    }

    return data;
  },
});

export const quotasPresetGroup: CommandGroup = defineSystemCommandGroup(
  'preset',
  'Manage concrete quota presets',
  [quotasPresetApply],
);
