import { createHash } from 'node:crypto';
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/sdk';
import { z } from 'zod';
import {
  CACHE_KEYS,
  CACHE_TTLS,
  DEFAULT_QUALITY_POLICY,
  QUALITY_POLICY_SCHEMA,
  QUALITY_RATCHETS_COLLECTION,
  QUALITY_SETTINGS_COLLECTION,
  encodeStandardRefId,
  type ModularityBudgets,
  type QualityPolicy,
  type ScopedRatchetRecord,
} from '../contracts/index.js';
import {
  createInvalidInputError,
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

const POLICY_CONFIG_KEYS = [
  'budgets',
  'classification',
  'zones',
  'diffGuards',
  'ratchets',
  'externalRatchets',
  'agentGuardrails',
] as const;

interface StoredRatchetDoc extends BaseDocument {
  id: string;
  standardId: string;
  state: 'active' | 'retired';
  record?: ScopedRatchetRecord;
  updatedAt: number;
}

interface StoredSettingsStateDoc extends BaseDocument {
  id: string;
  key: 'active';
  policy: Omit<QualityPolicy, 'ratchets'>;
  baseConfigDigest?: string;
  updatedAt: number;
}

function computePluginConfigDigest(raw: Record<string, unknown> | undefined): string {
  return createHash('sha1')
    .update(JSON.stringify(sortObjectKeysDeep(raw ?? {})))
    .digest('hex')
    .slice(0, 16);
}

const ensuredGovernanceDbs = new WeakSet<IDocumentDatabase>();

async function ensureGovernanceCollections(db: IDocumentDatabase): Promise<void> {
  if (ensuredGovernanceDbs.has(db)) {
    return;
  }
  try {
    await Promise.all([
      db.ensureCollection(QUALITY_RATCHETS_COLLECTION, {
        indexes: [{ path: 'standardId' }, { path: 'state' }],
      }),
      db.ensureCollection(QUALITY_SETTINGS_COLLECTION, {
        indexes: [{ path: 'key' }],
      }),
    ]);
    ensuredGovernanceDbs.add(db);
  } catch {
    // Allow databases without DDL privilege or NoOp stubs to fail open gracefully.
  }
}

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
  optional: z.boolean().optional(),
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
      `Invalid plugins.quality configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      'Ensure kb.config.jsonc -> plugins.quality conforms to the @kb-labs/quality settings schema.',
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

function hasExplicitPolicyConfig(raw: Record<string, unknown> | undefined): boolean {
  if (!raw) {
    return false;
  }
  return POLICY_CONFIG_KEYS.some((key) => raw[key] !== undefined);
}

export async function loadQualityPolicy(
  env: QualityExecutionEnv,
): Promise<{ policy: QualityPolicy; hasCustomConfig: boolean }> {
  const basePolicy = normalizeQualityPolicy(env.pluginConfig);
  let hasCustomConfig = hasExplicitPolicyConfig(env.pluginConfig);
  let mergedBase: Omit<QualityPolicy, 'ratchets'> = {
    schema: basePolicy.schema,
    budgets: basePolicy.budgets,
    classification: basePolicy.classification,
    zones: basePolicy.zones,
    diffGuards: basePolicy.diffGuards,
    externalRatchets: basePolicy.externalRatchets,
    agentGuardrails: basePolicy.agentGuardrails,
  };
  const mergedRatchets: Record<string, ScopedRatchetRecord> = {
    ...basePolicy.ratchets,
  };

  if (env.documentDatabase) {
    await ensureGovernanceCollections(env.documentDatabase);
    const [overrideDocs, ratchetDocs] = await Promise.all([
      env.documentDatabase
        .find<StoredSettingsStateDoc>(QUALITY_SETTINGS_COLLECTION, { key: 'active' }, { limit: 1 })
        .catch(() => []),
      env.documentDatabase
        .find<StoredRatchetDoc>(QUALITY_RATCHETS_COLLECTION, {}, { limit: 500 })
        .catch(() => []),
    ]);

    const currentConfigDigest = computePluginConfigDigest(env.pluginConfig);
    const activeOverride = overrideDocs[0];
    if (
      activeOverride?.policy &&
      (!activeOverride.baseConfigDigest || activeOverride.baseConfigDigest === currentConfigDigest)
    ) {
      mergedBase = {
        ...mergedBase,
        ...activeOverride.policy,
      };
      hasCustomConfig = true;
    }

    const sortedRatchets = [...ratchetDocs].sort((a, b) =>
      a.standardId.localeCompare(b.standardId),
    );
    for (const doc of sortedRatchets) {
      if (!doc.standardId) {
        continue;
      }
      if (doc.state === 'retired') {
        if (mergedRatchets[doc.standardId] !== undefined) {
          hasCustomConfig = true;
        }
        delete mergedRatchets[doc.standardId];
      } else if (doc.state === 'active' && doc.record) {
        mergedRatchets[doc.standardId] = doc.record;
        hasCustomConfig = true;
      }
    }
  }

  return {
    policy: normalizeQualityPolicy({
      ...mergedBase,
      ratchets: mergedRatchets,
    }),
    hasCustomConfig,
  };
}

export async function invalidateQualitySnapshotCaches(env: QualityExecutionEnv): Promise<void> {
  if (!env.cache) {
    return;
  }
  const nextEpoch = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const chunkKeys: string[] = [];
  for (const win of ['7d', '30d', '90d'] as const) {
    for (let i = 0; i < 8; i += 1) {
      chunkKeys.push(`${CACHE_KEYS.HOTSPOTS}:${win}:c:${i}`);
    }
  }
  const keys = [
    CACHE_KEYS.OVERVIEW,
    CACHE_KEYS.ARCHITECTURE,
    CACHE_KEYS.HOTSPOTS,
    CACHE_KEYS.STANDARDS,
    `${CACHE_KEYS.OVERVIEW}:7d`,
    `${CACHE_KEYS.OVERVIEW}:30d`,
    `${CACHE_KEYS.OVERVIEW}:90d`,
    `${CACHE_KEYS.HOTSPOTS}:7d`,
    `${CACHE_KEYS.HOTSPOTS}:30d`,
    `${CACHE_KEYS.HOTSPOTS}:30d`,
    `${CACHE_KEYS.HOTSPOTS}:90d`,
    ...chunkKeys,
  ];
  await Promise.all([
    env.cache.set(CACHE_KEYS.PROVIDER_EPOCH, nextEpoch, CACHE_TTLS.FILE_INDEX_MS).catch(() => undefined),
    ...keys.map((key) => env.cache!.delete(key).catch(() => undefined)),
  ]);
}

export async function saveQualityRatchetRecord(
  env: QualityExecutionEnv,
  standardId: string,
  record: ScopedRatchetRecord | null,
): Promise<void> {
  if (env.documentDatabase) {
    await ensureGovernanceCollections(env.documentDatabase);
    const nowMs = Date.now();
    const docId = encodeStandardRefId(standardId);
    const doc: StoredRatchetDoc = {
      id: docId,
      standardId,
      state: record ? 'active' : 'retired',
      ...(record ? { record } : {}),
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    await env.documentDatabase.updateOne<StoredRatchetDoc>(
      QUALITY_RATCHETS_COLLECTION,
      { standardId },
      { $set: doc },
      { upsert: true },
    );
  } else if (env.pluginConfig) {
    const existingRatchets =
      env.pluginConfig.ratchets && typeof env.pluginConfig.ratchets === 'object'
        ? { ...(env.pluginConfig.ratchets as Record<string, ScopedRatchetRecord>) }
        : {};
    if (record) {
      existingRatchets[standardId] = record;
    } else {
      delete existingRatchets[standardId];
    }
    env.pluginConfig.ratchets = existingRatchets;
  }

  await invalidateQualitySnapshotCaches(env);
}

export async function saveQualitySettingsState(
  env: QualityExecutionEnv,
  policy: QualityPolicy,
  options?: {
    persistOverride?: boolean;
    reconcileRatchets?: boolean;
    ratchetTransition?: {
      standardId: string;
      record: ScopedRatchetRecord | null;
    };
  },
): Promise<{ policy: QualityPolicy; hasCustomConfig: boolean }> {
  const normalized = normalizeQualityPolicy(policy);
  const persistOverride = options?.persistOverride !== false;
  const reconcileRatchets = options?.reconcileRatchets !== false;

  if (env.documentDatabase) {
    await ensureGovernanceCollections(env.documentDatabase);
    if (!persistOverride) {
      await env.documentDatabase
        .deleteMany<StoredSettingsStateDoc>(QUALITY_SETTINGS_COLLECTION, { key: 'active' })
        .catch(() => undefined);
    } else {
      const nowMs = Date.now();
      const baseConfigDigest = computePluginConfigDigest(env.pluginConfig);
      const { ratchets: nextRatchets, ...policyWithoutRatchets } = normalized;
      const doc: StoredSettingsStateDoc = {
        id: 'active',
        key: 'active',
        policy: policyWithoutRatchets,
        baseConfigDigest,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      await env.documentDatabase.updateOne<StoredSettingsStateDoc>(
        QUALITY_SETTINGS_COLLECTION,
        { key: 'active' },
        { $set: doc },
        { upsert: true },
      );

      if (reconcileRatchets) {
        // Reconcile explicit ratchets passed in standalone PUT /settings payloads
        const existingRatchetDocs = await env.documentDatabase
          .find<StoredRatchetDoc>(QUALITY_RATCHETS_COLLECTION, {}, { limit: 500 })
          .catch(() => []);
        const seenStandardIds = new Set<string>();
        for (const [stdId, rec] of Object.entries(nextRatchets)) {
          seenStandardIds.add(stdId);
          const docId = encodeStandardRefId(stdId);
          await env.documentDatabase.updateOne<StoredRatchetDoc>(
            QUALITY_RATCHETS_COLLECTION,
            { standardId: stdId },
            {
              $set: {
                id: docId,
                standardId: stdId,
                state: 'active',
                record: rec,
                createdAt: nowMs,
                updatedAt: nowMs,
              },
            },
            { upsert: true },
          );
        }
        for (const existingDoc of existingRatchetDocs) {
          if (existingDoc.standardId && !seenStandardIds.has(existingDoc.standardId)) {
            await env.documentDatabase.updateOne<StoredRatchetDoc>(
              QUALITY_RATCHETS_COLLECTION,
              { standardId: existingDoc.standardId },
              {
                $set: {
                  id: existingDoc.id || encodeStandardRefId(existingDoc.standardId),
                  standardId: existingDoc.standardId,
                  state: 'retired',
                  updatedAt: nowMs,
                },
              },
              { upsert: true },
            );
          }
        }
      }
    }
  } else if (env.pluginConfig && persistOverride) {
    Object.assign(env.pluginConfig, normalized);
  }

  if (options?.ratchetTransition) {
    await saveQualityRatchetRecord(
      env,
      options.ratchetTransition.standardId,
      options.ratchetTransition.record,
    );
  } else {
    await invalidateQualitySnapshotCaches(env);
  }

  if (!env.documentDatabase && !persistOverride) {
    return { policy: normalized, hasCustomConfig: true };
  }

  return loadQualityPolicy(env);
}
