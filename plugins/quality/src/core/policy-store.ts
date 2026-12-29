import { parseJsonc } from '@kb-labs/sdk';
import { z } from 'zod';
import {
  CACHE_KEYS,
  DEFAULT_QUALITY_POLICY,
  QUALITY_CACHE_PREFIX,
  QUALITY_POLICY_PATH,
  QUALITY_POLICY_SCHEMA,
  type ModularityBudgets,
  type QualityPolicy,
  type ScopedRatchetRecord,
} from '../contracts/index.js';
import {
  createInvalidInputError,
  isReadOnlyWriteError,
  sortObjectKeysDeep,
  toPosixPath,
} from '../utils/index.js';
import type { QualityExecutionEnv } from './runtime-io.js';

export {
  evaluateScopedStandard,
  evaluateExternalRatchetBridges,
  buildDebtCeilingSummaries,
  computeBudgetPreview,
  applyRatchetMutationToPolicy,
  type RawStandardFinding,
  type BuildStandardDescriptor,
  type PreviewableFile,
} from './ratchet-evaluator.js';

const READONLY_CACHE_KEY = `${QUALITY_CACHE_PREFIX}workspace-readonly`;

const lineBudgetSchema = z.object({
  warn: z.number().int().positive(),
  error: z.number().int().positive(),
});

const modularityBudgetsSchema = z.object({
  prodFileLines: lineBudgetSchema,
  testFileLines: lineBudgetSchema,
  maxNestingWarn: z.number().int().positive(),
});

const classificationSchema = z.object({
  testGlobs: z.array(z.string()),
  ignoreGlobs: z.array(z.string()),
});

const zoneRuleSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  globs: z.array(z.string()).min(1),
  layer: z.number().int().optional(),
  allowOnly: z.array(z.string()).optional(),
  forbid: z.array(z.string()).optional(),
  isolateSiblings: z.boolean().optional(),
  forbidNodeBuiltins: z.boolean().optional(),
});

const diffGuardSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  rationale: z.string().optional(),
  glob: z.string().min(1),
  pattern: z.string().min(1),
  isRegex: z.boolean().optional(),
  hint: z.string().min(1),
  enabled: z.boolean().default(true),
});

const scopedRatchetSchema = z.object({
  granularity: z.enum(['scoped', 'total']).default('scoped'),
  initialTotal: z.number().int().nonnegative(),
  ceilingTotal: z.number().int().nonnegative(),
  lockedAt: z.string(),
  reason: z.string().optional(),
  thresholdSnapshot: z.number().int().positive().optional(),
  entries: z.record(z.string(), z.number().int().nonnegative()).default({}),
});

const externalRatchetSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  rationale: z.string().optional(),
  domain: z.enum(['architecture', 'modularity', 'conventions', 'hygiene']).optional(),
  path: z.string().min(1),
  adapter: z.enum(['metric-map', 'array-map', 'array-field']),
  field: z.string().optional(),
  initialTotal: z.number().int().nonnegative().optional(),
});

const agentGuardrailsSchema = z.object({
  blockOversizedGrowth: z.boolean(),
  maxOversizedGrowthLines: z.number().int().nonnegative(),
  enforceDiffGuards: z.boolean(),
  enforceRatchets: z.boolean(),
});

const partialPolicySchema = z.object({
  schema: z.string().optional(),
  budgets: modularityBudgetsSchema.partial().optional(),
  classification: classificationSchema.partial().optional(),
  zones: z.array(zoneRuleSchema).optional(),
  diffGuards: z.array(diffGuardSchema).optional(),
  ratchets: z.record(z.string(), scopedRatchetSchema).optional(),
  externalRatchets: z.array(externalRatchetSchema).optional(),
  agentGuardrails: agentGuardrailsSchema.partial().optional(),
});

export function validateModularityBudgets(budgets: ModularityBudgets): void {
  if (budgets.prodFileLines.warn <= 0 || budgets.prodFileLines.error < budgets.prodFileLines.warn) {
    throw createInvalidInputError(
      `Invalid production file budget (warn=${budgets.prodFileLines.warn}, error=${budgets.prodFileLines.error}): error threshold must be >= warn threshold.`,
      'Set prodFileLines.error >= prodFileLines.warn > 0.',
    );
  }
  if (budgets.testFileLines.warn <= 0 || budgets.testFileLines.error < budgets.testFileLines.warn) {
    throw createInvalidInputError(
      `Invalid test file budget (warn=${budgets.testFileLines.warn}, error=${budgets.testFileLines.error}): error threshold must be >= warn threshold.`,
      'Set testFileLines.error >= testFileLines.warn > 0.',
    );
  }
  if (budgets.maxNestingWarn <= 0) {
    throw createInvalidInputError(
      `Invalid maxNestingWarn (${budgets.maxNestingWarn}): must be a positive integer.`,
      'Set maxNestingWarn >= 1.',
    );
  }
}

export function normalizeQualityPolicy(raw: unknown): QualityPolicy {
  if (!raw || typeof raw !== 'object') {
    return structuredClone(DEFAULT_QUALITY_POLICY);
  }
  const parsed = partialPolicySchema.safeParse(raw);
  if (!parsed.success) {
    throw createInvalidInputError(
      `Invalid .kb/quality.json policy: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      'Ensure .kb/quality.json conforms to schema "kb.quality-policy/1".',
    );
  }
  const data = parsed.data;
  const budgets: ModularityBudgets = {
    prodFileLines: data.budgets?.prodFileLines ?? { ...DEFAULT_QUALITY_POLICY.budgets.prodFileLines },
    testFileLines: data.budgets?.testFileLines ?? { ...DEFAULT_QUALITY_POLICY.budgets.testFileLines },
    maxNestingWarn: data.budgets?.maxNestingWarn ?? DEFAULT_QUALITY_POLICY.budgets.maxNestingWarn,
  };

  validateModularityBudgets(budgets);

  const ratchets: Record<string, ScopedRatchetRecord> = {};
  for (const [stdId, rec] of Object.entries(data.ratchets ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const sortedEntries: Record<string, number> = {};
    let sumEntries = 0;
    for (const [entryKey, count] of Object.entries(rec.entries).sort(([a], [b]) => a.localeCompare(b))) {
      const normalizedKey = toPosixPath(entryKey) || entryKey;
      if (count > 0) {
        sortedEntries[normalizedKey] = count;
        sumEntries += count;
      }
    }
    const ceilingTotal =
      rec.granularity === 'scoped'
        ? Object.keys(rec.entries).length > 0
          ? sumEntries
          : rec.ceilingTotal
        : rec.ceilingTotal;
    ratchets[stdId] = {
      granularity: rec.granularity,
      initialTotal: Math.max(rec.initialTotal, ceilingTotal),
      ceilingTotal,
      lockedAt: rec.lockedAt,
      ...(rec.reason ? { reason: rec.reason } : {}),
      ...(rec.thresholdSnapshot !== undefined ? { thresholdSnapshot: rec.thresholdSnapshot } : {}),
      entries: sortedEntries,
    };
  }

  return {
    schema: QUALITY_POLICY_SCHEMA,
    budgets,
    classification: {
      testGlobs: data.classification?.testGlobs ?? [...DEFAULT_QUALITY_POLICY.classification.testGlobs],
      ignoreGlobs: data.classification?.ignoreGlobs ?? [...DEFAULT_QUALITY_POLICY.classification.ignoreGlobs],
    },
    zones: data.zones ?? [...DEFAULT_QUALITY_POLICY.zones],
    diffGuards: (data.diffGuards ?? DEFAULT_QUALITY_POLICY.diffGuards).map((guard) => ({
      ...guard,
      enabled: guard.enabled ?? true,
    })),
    ratchets,
    externalRatchets: data.externalRatchets ?? [...DEFAULT_QUALITY_POLICY.externalRatchets],
    agentGuardrails: {
      blockOversizedGrowth:
        data.agentGuardrails?.blockOversizedGrowth ?? DEFAULT_QUALITY_POLICY.agentGuardrails.blockOversizedGrowth,
      maxOversizedGrowthLines:
        data.agentGuardrails?.maxOversizedGrowthLines ?? DEFAULT_QUALITY_POLICY.agentGuardrails.maxOversizedGrowthLines,
      enforceDiffGuards:
        data.agentGuardrails?.enforceDiffGuards ?? DEFAULT_QUALITY_POLICY.agentGuardrails.enforceDiffGuards,
      enforceRatchets:
        data.agentGuardrails?.enforceRatchets ?? DEFAULT_QUALITY_POLICY.agentGuardrails.enforceRatchets,
    },
  };
}

export function serializeQualityPolicy(policy: QualityPolicy): string {
  const normalized = normalizeQualityPolicy(policy);
  const sorted = sortObjectKeysDeep(normalized);
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

export async function loadQualityPolicy(
  env: QualityExecutionEnv,
): Promise<{ policy: QualityPolicy; exists: boolean }> {
  try {
    const exists = await env.fs.exists(QUALITY_POLICY_PATH);
    if (!exists) {
      return { policy: structuredClone(DEFAULT_QUALITY_POLICY), exists: false };
    }
    const content = await env.fs.readFile(QUALITY_POLICY_PATH, 'utf-8');
    const parsed = parseJsonc(content);
    return { policy: normalizeQualityPolicy(parsed), exists: true };
  } catch (err) {
    if (err instanceof Error && err.name === 'QualityServiceError') {
      throw err;
    }
    return { policy: structuredClone(DEFAULT_QUALITY_POLICY), exists: false };
  }
}

export async function invalidateQualitySnapshotCaches(env: QualityExecutionEnv): Promise<void> {
  if (!env.cache) {
    return;
  }
  const keys = [
    CACHE_KEYS.OVERVIEW,
    CACHE_KEYS.ARCHITECTURE,
    CACHE_KEYS.HOTSPOTS,
    CACHE_KEYS.STANDARDS,
    `${CACHE_KEYS.OVERVIEW}:7d`,
    `${CACHE_KEYS.OVERVIEW}:30d`,
    `${CACHE_KEYS.OVERVIEW}:90d`,
  ];
  await Promise.all(keys.map((key) => env.cache!.delete(key).catch(() => undefined)));
}

export async function writeQualityPolicy(
  env: QualityExecutionEnv,
  policy: QualityPolicy,
): Promise<{ policy: QualityPolicy; isWorkspaceWritable: boolean; patchJson: string }> {
  const normalized = normalizeQualityPolicy(policy);
  const patchJson = serializeQualityPolicy(normalized);

  if (env.env('KB_WORKSPACE_READONLY') === '1' || env.env('KB_READONLY_WORKSPACE') === '1') {
    await env.cache?.set(READONLY_CACHE_KEY, true, 60_000).catch(() => undefined);
    return { policy: normalized, isWorkspaceWritable: false, patchJson };
  }

  try {
    await env.fs.writeFile(QUALITY_POLICY_PATH, patchJson, { encoding: 'utf-8' });
    await env.cache?.delete(READONLY_CACHE_KEY).catch(() => undefined);
    await invalidateQualitySnapshotCaches(env);
    return { policy: normalized, isWorkspaceWritable: true, patchJson };
  } catch (err) {
    if (isReadOnlyWriteError(err)) {
      await env.cache?.set(READONLY_CACHE_KEY, true, 60_000).catch(() => undefined);
      return { policy: normalized, isWorkspaceWritable: false, patchJson };
    }
    throw err;
  }
}

export async function detectWorkspaceWritable(env: QualityExecutionEnv): Promise<boolean> {
  if (env.env('KB_WORKSPACE_READONLY') === '1' || env.env('KB_READONLY_WORKSPACE') === '1') {
    return false;
  }
  try {
    const cachedReadonly = await env.cache?.get<boolean>(READONLY_CACHE_KEY);
    if (cachedReadonly === true) {
      return false;
    }
  } catch {
    // Ignore cache errors
  }
  return true;
}

export async function checkIsPolicyDirty(
  env: QualityExecutionEnv,
  isGitRepo: boolean,
): Promise<boolean> {
  if (!isGitRepo) {
    return false;
  }
  try {
    const res = await env.shell.exec('git', ['status', '--porcelain', '--', QUALITY_POLICY_PATH], {
      cwd: env.cwd,
      timeout: 5_000,
    });
    return res.ok && res.stdout.trim().length > 0;
  } catch {
    return false;
  }
}
