/**
 * Plugin engineering policy & ADR-0065 runtime settings contracts (`kb.config.jsonc` -> `plugins.quality`).
 * Zero project-specific or namespace-specific hardcoding.
 */

import { QUALITY_POLICY_SCHEMA } from './constants.js';

export type QualityWindow = '7d' | '30d' | '90d';

export type FileRole = 'prod' | 'test' | 'docs' | 'config' | 'ignored';

export type StandardDomain = 'architecture' | 'modularity' | 'conventions' | 'hygiene';

export interface LineBudgetThreshold {
  warn: number;
  error: number;
}

export interface ModularityBudgets {
  prodFileLines: LineBudgetThreshold;
  testFileLines: LineBudgetThreshold;
  maxNestingWarn: number;
}

export interface CodebaseClassification {
  testGlobs: string[];
  ignoreGlobs: string[];
}

export interface ZonePolicyRule {
  id: string;
  label: string;
  globs: string[];
  layer?: number;
  /** If set, internal imports from this zone may only target listed zone IDs or package globs. */
  allowOnly?: string[];
  /** Explicit forbidden target zone IDs or package/module globs. */
  forbid?: string[];
  /** Forbid imports between distinct sub-packages/subfolders inside the same zone. */
  isolateSiblings?: boolean;
  /** Forbid `node:*` built-in imports (e.g. for browser UI zones). */
  forbidNodeBuiltins?: boolean;
}

export interface DiffGuardRule {
  id: string;
  title: string;
  rationale?: string;
  glob: string;
  /** Substring or regular expression pattern evaluated on newly added code lines. */
  pattern: string;
  isRegex?: boolean;
  hint: string;
  enabled: boolean;
}

export interface ScopedRatchetRecord {
  granularity: 'scoped' | 'total';
  initialTotal: number;
  ceilingTotal: number;
  lockedAt: string;
  reason?: string;
  thresholdSnapshot?: number;
  /** Deterministically sorted map of relative file path or package name -> max allowed violation count. */
  entries: Record<string, number>;
}

export type ExternalRatchetAdapterKind = 'metric-map' | 'array-map' | 'array-field';

export interface ExternalRatchetBridge {
  id: string;
  title: string;
  rationale?: string;
  domain?: StandardDomain;
  /** Workspace-relative path to an existing JSON baseline/burnlist file. */
  path: string;
  adapter: ExternalRatchetAdapterKind;
  /** Top-level JSON field containing entries (defaults to `'entries'`). */
  field?: string;
  initialTotal?: number;
  /** When true, silently skip if the baseline file does not exist in the current repository. */
  optional?: boolean;
}

export interface AgentGuardrailsPolicy {
  blockOversizedGrowth: boolean;
  maxOversizedGrowthLines: number;
  enforceDiffGuards: boolean;
  enforceRatchets: boolean;
}

export interface QualityPolicy {
  schema: typeof QUALITY_POLICY_SCHEMA;
  budgets: ModularityBudgets;
  classification: CodebaseClassification;
  zones: ZonePolicyRule[];
  diffGuards: DiffGuardRule[];
  ratchets: Record<string, ScopedRatchetRecord>;
  externalRatchets: ExternalRatchetBridge[];
  agentGuardrails: AgentGuardrailsPolicy;
}

export interface QualityRuntimeSettings {
  devkitPath?: string;
  knipMode: 'cached' | 'manual' | 'disabled';
  defaultWindow: QualityWindow;
}

const TS_IGNORE_DIRECTIVE = `@${'ts-ignore'}`;
const TS_EXPECT_ERROR_DIRECTIVE = `@${'ts-expect-error'}`;

export const DEFAULT_QUALITY_POLICY: QualityPolicy = {
  schema: QUALITY_POLICY_SCHEMA,
  budgets: {
    prodFileLines: { warn: 600, error: 900 },
    testFileLines: { warn: 900, error: 1400 },
    maxNestingWarn: 6,
  },
  classification: {
    testGlobs: [
      '**/*.test.*',
      '**/*.spec.*',
      '**/__tests__/**',
      '**/*_test.go',
      'e2e/**',
      '**/*.journey.yaml',
    ],
    ignoreGlobs: [
      'dist/**',
      'build/**',
      'out/**',
      'coverage/**',
      '.next/**',
      '.turbo/**',
      'vendor/**',
      'target/**',
      '**/*.min.*',
      '**/*.gen.*',
      '**/*.pb.go',
      '**/*.d.ts',
      '**/pnpm-lock.yaml',
      '**/package-lock.json',
      '**/yarn.lock',
      '**/go.sum',
      '**/Cargo.lock',
    ],
  },
  zones: [],
  diffGuards: [
    {
      id: 'no-ts-ignore',
      title: `No new ${TS_IGNORE_DIRECTIVE} directives`,
      rationale: 'Keep type suppressions explicit and justified instead of silencing compiler checks.',
      glob: '**/*.{ts,tsx}',
      pattern: `(?:\\/\\/|\\/\\*)\\s*${TS_IGNORE_DIRECTIVE}\\b`,
      isRegex: true,
      hint: `Resolve the underlying type mismatch or use a documented ${TS_EXPECT_ERROR_DIRECTIVE} when testing invalid inputs.`,
      enabled: true,
    },
    {
      id: 'no-explicit-as-any',
      title: 'No new unsafe `as any` casts',
      rationale: 'Unsafe `as any` casts bypass type boundaries and mask runtime contract regressions.',
      glob: '**/*.{ts,tsx}',
      pattern: '(?:[)\\]\\w}])\\s+as\\s+any\\b',
      isRegex: true,
      hint: 'Narrow the value from `unknown` with a type guard or use the typed contract interface.',
      enabled: true,
    },
  ],
  ratchets: {},
  externalRatchets: [],
  agentGuardrails: {
    blockOversizedGrowth: true,
    maxOversizedGrowthLines: 20,
    enforceDiffGuards: true,
    enforceRatchets: true,
  },
};

export const DEFAULT_QUALITY_RUNTIME_SETTINGS: QualityRuntimeSettings = {
  knipMode: 'cached',
  defaultWindow: '30d',
};

export const DEFAULT_QUALITY_PLUGIN_SETTINGS: Omit<QualityPolicy, 'schema'> & QualityRuntimeSettings = {
  budgets: DEFAULT_QUALITY_POLICY.budgets,
  classification: DEFAULT_QUALITY_POLICY.classification,
  zones: DEFAULT_QUALITY_POLICY.zones,
  diffGuards: DEFAULT_QUALITY_POLICY.diffGuards,
  ratchets: DEFAULT_QUALITY_POLICY.ratchets,
  externalRatchets: DEFAULT_QUALITY_POLICY.externalRatchets,
  agentGuardrails: DEFAULT_QUALITY_POLICY.agentGuardrails,
  ...DEFAULT_QUALITY_RUNTIME_SETTINGS,
};

/**
 * Encode a standard identifier (e.g. `budgets:prod-file-error`) into an
 * Activity-reference-safe slug matching `/^[a-zA-Z0-9_-]+$/`.
 */
export function encodeStandardRefId(standardId: string): string {
  const slug = standardId
    .trim()
    .replace(/:/g, '--')
    .replace(/[^a-zA-Z0-9_-]/g, '_');
  return slug || 'unknown-standard';
}

/**
 * Check whether an active `standardId` matches either its raw ID or its
 * Activity reference slug (`budgets:prod-file-error` or `budgets--prod-file-error`).
 */
export function matchesStandardRefId(standardId: string, candidateIdOrSlug: string): boolean {
  const trimmed = candidateIdOrSlug.trim();
  if (!trimmed) {
    return false;
  }
  return standardId === trimmed || encodeStandardRefId(standardId) === trimmed;
}
