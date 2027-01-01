/**
 * @module @kb-labs/core-platform/quotas/presets
 *
 * Concrete editable quota presets matching ADR-0076 / Design Plan Rev 10 §4.
 */

import { NANO_PER_USD } from './femto-math.js';
import type {
  QuotaMetric,
  QuotaMode,
  QuotaResource,
  QuotaScopeType,
  QuotaUnpricedModelPolicy,
  QuotaWindow,
} from './types.js';

export type QuotaPresetId = 'monitor-only' | 'balanced-team' | 'strict-sandbox';

export interface QuotaPresetPolicySpec {
  scopeType: Extract<QuotaScopeType, 'tenant' | 'project_default' | 'user_default'>;
  resource: QuotaResource;
  metric: QuotaMetric;
  window: QuotaWindow;
  mode: QuotaMode;
  limitCanonical: string;
  thresholdsPct: number[];
  unpricedModelPolicy: QuotaUnpricedModelPolicy;
}

export interface QuotaPresetDefinition {
  presetId: QuotaPresetId;
  label: string;
  description: string;
  policies: QuotaPresetPolicySpec[];
}

const GIB = 1024n * 1024n * 1024n;

function usdNano(dollars: bigint): string {
  return (dollars * NANO_PER_USD).toString();
}

export const QUOTA_PRESETS: Readonly<Record<QuotaPresetId, QuotaPresetDefinition>> = {
  'monitor-only': {
    presetId: 'monitor-only',
    label: 'Monitor only',
    description:
      'Non-blocking warn-mode budgets ($500 tenant / $100 project / $25 user / 500k vectors / 20 GiB).',
    policies: [
      {
        scopeType: 'tenant',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'calendar_month',
        mode: 'warn',
        limitCanonical: usdNano(500n),
        thresholdsPct: [50, 80, 100],
        unpricedModelPolicy: 'deny',
      },
      {
        scopeType: 'project_default',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'calendar_month',
        mode: 'warn',
        limitCanonical: usdNano(100n),
        thresholdsPct: [50, 80, 100],
        unpricedModelPolicy: 'deny',
      },
      {
        scopeType: 'user_default',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'warn',
        limitCanonical: usdNano(25n),
        thresholdsPct: [50, 80, 100],
        unpricedModelPolicy: 'deny',
      },
      {
        scopeType: 'project_default',
        resource: 'vectorStore',
        metric: 'vectorStore.stored_vectors',
        window: 'gauge',
        mode: 'warn',
        limitCanonical: '500000',
        thresholdsPct: [50, 80, 100],
        unpricedModelPolicy: 'deny',
      },
      {
        scopeType: 'project_default',
        resource: 'storage',
        metric: 'storage.stored_bytes',
        window: 'gauge',
        mode: 'warn',
        limitCanonical: (20n * GIB).toString(),
        thresholdsPct: [50, 80, 100],
        unpricedModelPolicy: 'deny',
      },
    ],
  },
  'balanced-team': {
    presetId: 'balanced-team',
    label: 'Balanced Team',
    description:
      'Hard team guardrails ($250 tenant / $60 project / $15 user / 250k vectors / 10 GiB).',
    policies: [
      {
        scopeType: 'tenant',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'calendar_month',
        mode: 'hard',
        limitCanonical: usdNano(250n),
        thresholdsPct: [80, 100],
        unpricedModelPolicy: 'deny',
      },
      {
        scopeType: 'project_default',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'calendar_month',
        mode: 'hard',
        limitCanonical: usdNano(60n),
        thresholdsPct: [80, 100],
        unpricedModelPolicy: 'deny',
      },
      {
        scopeType: 'user_default',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        limitCanonical: usdNano(15n),
        thresholdsPct: [80, 100],
        unpricedModelPolicy: 'deny',
      },
      {
        scopeType: 'project_default',
        resource: 'vectorStore',
        metric: 'vectorStore.stored_vectors',
        window: 'gauge',
        mode: 'hard',
        limitCanonical: '250000',
        thresholdsPct: [80, 100],
        unpricedModelPolicy: 'deny',
      },
      {
        scopeType: 'project_default',
        resource: 'storage',
        metric: 'storage.stored_bytes',
        window: 'gauge',
        mode: 'hard',
        limitCanonical: (10n * GIB).toString(),
        thresholdsPct: [80, 100],
        unpricedModelPolicy: 'deny',
      },
    ],
  },
  'strict-sandbox': {
    presetId: 'strict-sandbox',
    label: 'Strict Sandbox',
    description:
      'Tight hard ceilings ($50 tenant / $15 project / $5 user / 50k vectors / 2 GiB).',
    policies: [
      {
        scopeType: 'tenant',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'calendar_month',
        mode: 'hard',
        limitCanonical: usdNano(50n),
        thresholdsPct: [50, 80, 100],
        unpricedModelPolicy: 'deny',
      },
      {
        scopeType: 'project_default',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'calendar_month',
        mode: 'hard',
        limitCanonical: usdNano(15n),
        thresholdsPct: [50, 80, 100],
        unpricedModelPolicy: 'deny',
      },
      {
        scopeType: 'user_default',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        limitCanonical: usdNano(5n),
        thresholdsPct: [50, 80, 100],
        unpricedModelPolicy: 'deny',
      },
      {
        scopeType: 'project_default',
        resource: 'vectorStore',
        metric: 'vectorStore.stored_vectors',
        window: 'gauge',
        mode: 'hard',
        limitCanonical: '50000',
        thresholdsPct: [50, 80, 100],
        unpricedModelPolicy: 'deny',
      },
      {
        scopeType: 'project_default',
        resource: 'storage',
        metric: 'storage.stored_bytes',
        window: 'gauge',
        mode: 'hard',
        limitCanonical: (2n * GIB).toString(),
        thresholdsPct: [50, 80, 100],
        unpricedModelPolicy: 'deny',
      },
    ],
  },
};

export function getQuotaPreset(presetId: QuotaPresetId): QuotaPresetDefinition {
  const preset = QUOTA_PRESETS[presetId];
  if (!preset) {
    throw new RangeError(`Unknown quota preset: "${String(presetId)}"`);
  }
  return preset;
}
