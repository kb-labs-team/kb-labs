import type { QACaseExecutionModel, QACaseMode } from './cases.js';

export type QACatalogDefaultScope = 'release' | 'all';
export type QAAttentionMode = 'pending' | 'pending_and_failures' | 'off';

export interface QAReleaseProfileConfig {
  mode: QACaseMode;
  os: 'linux' | 'macos';
  topology: 'local' | 'self-hosted';
  required: boolean;
}

export interface QAGatesConfig {
  /** Require a product case for newly discovered public commands, routes, plugins, or adapters. */
  requireCaseForNewSurfaces: boolean;
  /** Require new E2E/Journey specs to prove failure sensitivity against broken targets. */
  requireFailureProofForNewE2e: boolean;
  /** Automatically pass verification when protected obligations only grow (`base ⊆ current`). */
  autoAllowTestAdditions: boolean;
}

export interface QACiConfig {
  provider?: 'github-actions';
  repository?: string;
  dataBranch?: string;
  artifactRetentionDays?: number;
  workflows?: string[];
}

export interface QAPluginConfig {
  /** Case catalog directory relative to repository root. Default: docs/qa/scenarios. */
  casesPath: string;
  /** Release verification profiles keyed by profile ID. */
  profiles: Record<string, QAReleaseProfileConfig>;
  /** Supported execution models for step-declared profile applicability. */
  executionModels: QACaseExecutionModel[];
  /** Verification guardrails (`failOnSkipped: true` is an immutable fail-closed invariant). */
  gates: QAGatesConfig;
  /** Optional CI dossier & flaky synchronization settings. */
  ci?: QACiConfig;
  /** Maximum history entries kept for run/flaky ledgers. Default: 100. */
  historyMaxEntries: number;
  /** Default Studio catalog scope (`userOverridable`). */
  defaultScope: QACatalogDefaultScope;
  /** Studio navigation attention dot trigger (`userOverridable`). */
  attentionMode: QAAttentionMode;
}

export const defaultQAConfig: QAPluginConfig = {
  casesPath: 'docs/qa/scenarios',
  profiles: {
    'local-linux': {
      mode: 'local',
      os: 'linux',
      topology: 'local',
      required: true,
    },
    'local-macos': {
      mode: 'local',
      os: 'macos',
      topology: 'local',
      required: true,
    },
    'secured-linux': {
      mode: 'secured',
      os: 'linux',
      topology: 'self-hosted',
      required: true,
    },
  },
  executionModels: ['in-process', 'subprocess', 'worker-pool'],
  gates: {
    requireCaseForNewSurfaces: true,
    requireFailureProofForNewE2e: true,
    autoAllowTestAdditions: true,
  },
  historyMaxEntries: 100,
  defaultScope: 'release',
  attentionMode: 'pending',
};

export const QA_USER_OVERRIDABLE_SETTINGS = [
  'defaultScope',
  'attentionMode',
] as const;

export const qaSettingsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    casesPath: {
      type: 'string',
      minLength: 1,
    },
    profiles: {
      type: 'object',
      minProperties: 1,
      additionalProperties: {
        type: 'object',
        additionalProperties: false,
        required: ['mode', 'os', 'topology', 'required'],
        properties: {
          mode: { type: 'string', enum: ['local', 'secured'] },
          os: { type: 'string', enum: ['linux', 'macos'] },
          topology: { type: 'string', enum: ['local', 'self-hosted'] },
          required: { type: 'boolean' },
        },
      },
    },
    executionModels: {
      type: 'array',
      minItems: 1,
      uniqueItems: true,
      items: {
        type: 'string',
        enum: ['in-process', 'subprocess', 'worker-pool'],
      },
    },
    gates: {
      type: 'object',
      additionalProperties: false,
      required: [
        'requireCaseForNewSurfaces',
        'requireFailureProofForNewE2e',
        'autoAllowTestAdditions',
      ],
      properties: {
        requireCaseForNewSurfaces: { type: 'boolean' },
        requireFailureProofForNewE2e: { type: 'boolean' },
        autoAllowTestAdditions: { type: 'boolean' },
      },
    },
    ci: {
      type: 'object',
      additionalProperties: false,
      properties: {
        provider: { type: 'string', enum: ['github-actions'] },
        repository: { type: 'string', minLength: 1 },
        dataBranch: { type: 'string', minLength: 1 },
        artifactRetentionDays: { type: 'integer', minimum: 1, maximum: 365 },
        workflows: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
        },
      },
    },
    historyMaxEntries: {
      type: 'integer',
      minimum: 10,
      maximum: 1000,
    },
    defaultScope: {
      type: 'string',
      enum: ['release', 'all'],
    },
    attentionMode: {
      type: 'string',
      enum: ['pending', 'pending_and_failures', 'off'],
    },
  },
} as const;
