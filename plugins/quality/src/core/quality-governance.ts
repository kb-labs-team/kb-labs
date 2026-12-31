import {
  CACHE_KEYS,
  QUALITY_CONFIG_SECTION,
  type OverviewResponse,
  type ProviderRefreshRequest,
  type ProviderRefreshResponse,
  type QualityDebtItem,
  type QualityDebtListResponse,
  type RatchetMutationRequest,
  type RatchetMutationResponse,
  type ScopedRatchetRecord,
  type SettingsPreviewRequest,
  type SettingsPreviewResponse,
  type SettingsResponse,
  type StandardsResponse,
  type UpdateSettingsRequest,
  type UpdateSettingsResponse,
} from '../contracts/index.js';
import { createInvalidInputError } from '../utils/index.js';
import { getQualityBrief } from './brief-service.js';
import { publishGovernanceMilestone } from './activity-governance.js';
import { computeAuditCacheStamp } from './devkit-audit.js';
import { computeDevkitCacheStamp, evaluateDevkitProvider } from './devkit-provider.js';
import { buildHotspotEntries } from './git-telemetry.js';
import { evaluateKnipProvider } from './knip-provider.js';
import {
  applyRatchetMutationToPolicy,
  computeBudgetPreview,
  invalidateQualitySnapshotCaches,
  loadQualityPolicy,
  normalizeQualityPolicy,
  saveQualityRatchetRecord,
  saveQualitySettingsState,
  type RawStandardFinding,
} from './policy-store.js';
import { matchZoneForPath } from './polyglot-imports.js';
import { assembleQualityState } from './quality-assembler.js';
import { computeWorkspaceCacheStamp } from './quality-service.js';
import type { QualityExecutionEnv } from './runtime-io.js';
import {
  classifyFileRole,
  detectLanguage,
  scanWorkspaceFiles,
} from './scanner.js';

export { getQualityBrief };

export async function refreshQualityProviders(
  env: QualityExecutionEnv,
  request?: Partial<ProviderRefreshRequest>,
): Promise<ProviderRefreshResponse> {
  const target = request?.provider ?? 'all';
  if (target !== 'devkit' && target !== 'knip' && target !== 'all') {
    throw createInvalidInputError(
      `Invalid provider "${String(target)}". Expected "devkit", "knip", or "all".`,
      'Pass { "provider": "devkit" | "knip" | "all" }.',
    );
  }

  const { policy } = await loadQualityPolicy(env);
  const headRes = await env.shell.exec('git', ['rev-parse', 'HEAD'], { cwd: env.cwd, timeout: 5_000 }).catch(() => null);
  const headSha = headRes?.ok && headRes.stdout.trim() ? headRes.stdout.trim() : undefined;

  if (target === 'devkit' || target === 'all') {
    const devkitStamp = await computeDevkitCacheStamp(env, headSha);
    const auditStamp = await computeAuditCacheStamp(env, headSha);
    await env.cache?.delete(CACHE_KEYS.DEVKIT_CHECK).catch(() => undefined);
    await env.cache?.delete(CACHE_KEYS.DEVKIT_DEPS).catch(() => undefined);
    await env.cache?.delete(CACHE_KEYS.DEVKIT_AUDIT).catch(() => undefined);
    await env.cache?.delete(`${CACHE_KEYS.DEVKIT_AUDIT}:${devkitStamp}`).catch(() => undefined);
    await env.cache?.delete(`${CACHE_KEYS.DEVKIT_AUDIT}:${auditStamp}`).catch(() => undefined);
    await evaluateDevkitProvider(env, policy, headSha, true);
  }
  if (target === 'knip' || target === 'all') {
    await env.cache?.delete(CACHE_KEYS.KNIP).catch(() => undefined);
    await evaluateKnipProvider(env, policy, headSha, { runIfCold: true, forceRefresh: true });
  }

  await invalidateQualitySnapshotCaches(env);
  const state = await assembleQualityState(env, env.runtimeSettings.defaultWindow);

  return {
    ok: true,
    refreshedAt: new Date().toISOString(),
    providers: state.providers,
  };
}

export async function getQualitySettings(env: QualityExecutionEnv): Promise<SettingsResponse> {
  if (env.cache) {
    const stamp = await computeWorkspaceCacheStamp(env);
    if (stamp) {
      const [cachedStandards, cachedOverview] = await Promise.all([
        env.cache.get<StandardsResponse>(`${CACHE_KEYS.STANDARDS}:${stamp}`).catch(() => null),
        env.cache
          .get<OverviewResponse>(`${CACHE_KEYS.OVERVIEW}:${env.runtimeSettings.defaultWindow}:${stamp}`)
          .catch(() => null),
      ]);
      const warm = cachedStandards ?? cachedOverview;
      if (warm) {
        const { policy, hasCustomConfig } = await loadQualityPolicy(env);
        return {
          meta: warm.meta,
          policy,
          runtimeSettings: env.runtimeSettings,
          providers: warm.providers,
          hasCustomConfig,
          configSection: QUALITY_CONFIG_SECTION,
        };
      }
    }
  }

  const state = await assembleQualityState(env, env.runtimeSettings.defaultWindow);
  return {
    meta: state.meta,
    policy: state.policy,
    runtimeSettings: env.runtimeSettings,
    providers: state.providers,
    hasCustomConfig: state.hasCustomConfig,
    configSection: QUALITY_CONFIG_SECTION,
  };
}

export async function previewQualitySettings(
  env: QualityExecutionEnv,
  request: SettingsPreviewRequest,
): Promise<SettingsPreviewResponse> {
  if (!request || typeof request !== 'object' || !request.budgets) {
    throw createInvalidInputError(
      'Missing `budgets` payload in settings preview request.',
      'Provide { budgets: { prodFileLines, testFileLines, maxNestingWarn } }.',
    );
  }
  const { policy } = await loadQualityPolicy(env);
  const scan = await scanWorkspaceFiles(env, policy);

  return computeBudgetPreview(
    scan.files.map((f) => ({ path: f.path, role: f.role, codeLines: f.codeLines })),
    policy,
    request,
    (filePath, classification) => classifyFileRole(filePath, detectLanguage(filePath), classification),
  );
}

export async function updateQualitySettings(
  env: QualityExecutionEnv,
  request: UpdateSettingsRequest,
): Promise<UpdateSettingsResponse> {
  if (!request || typeof request !== 'object' || !request.policy) {
    throw createInvalidInputError(
      'Missing `policy` object in settings update request.',
      'Provide { policy: QualityPolicy, applyCeilingTransition?: "freeze" | "tighten" | "lock-strict" | "none" }.',
    );
  }

  let nextPolicy = normalizeQualityPolicy(request.policy);
  let ratchetTransition:
    | { standardId: string; record: ScopedRatchetRecord | null }
    | undefined;

  if (request.applyCeilingTransition && request.applyCeilingTransition !== 'none') {
    const { policy: currentPolicy } = await loadQualityPolicy(env);
    nextPolicy = {
      ...nextPolicy,
      ratchets: { ...currentPolicy.ratchets, ...nextPolicy.ratchets },
    };
    const scan = await scanWorkspaceFiles(env, nextPolicy);
    const prodFindings: RawStandardFinding[] = scan.files
      .filter((f) => f.role === 'prod' && f.codeLines >= nextPolicy.budgets.prodFileLines.error)
      .map((f) => ({
        key: `budgets:prod-file-error:${f.path}`,
        scopeKey: f.path,
        kind: 'file',
        path: f.path,
        message: `${f.path} exceeds prod error budget.`,
      }));
    const mutated = applyRatchetMutationToPolicy(
      nextPolicy,
      'budgets:prod-file-error',
      request.applyCeilingTransition,
      prodFindings,
      { thresholdSnapshot: nextPolicy.budgets.prodFileLines.error },
    );
    nextPolicy = mutated.nextPolicy;
    ratchetTransition = {
      standardId: 'budgets:prod-file-error',
      record: nextPolicy.ratchets['budgets:prod-file-error'] ?? null,
    };
  }

  const saved = await saveQualitySettingsState(env, nextPolicy, {
    persistOverride: request.persistOverride,
    reconcileRatchets: request.reconcileRatchets,
    ...(ratchetTransition ? { ratchetTransition } : {}),
  });
  await publishGovernanceMilestone(env, {
    type: 'quality.policy.updated',
    ...(request.applyCeilingTransition && request.applyCeilingTransition !== 'none'
      ? {
          standardId: 'budgets:prod-file-error',
          referenceLabel: 'Inspect production file budget in Quality',
        }
      : {}),
    summary: `Updated quality settings (${QUALITY_CONFIG_SECTION}): prod budget ${saved.policy.budgets.prodFileLines.warn}/${saved.policy.budgets.prodFileLines.error} lines, test budget ${saved.policy.budgets.testFileLines.warn}/${saved.policy.budgets.testFileLines.error} lines`,
  });
  return {
    ok: true,
    policy: saved.policy,
    configSection: QUALITY_CONFIG_SECTION,
  };
}

export async function mutateQualityRatchet(
  env: QualityExecutionEnv,
  request: RatchetMutationRequest,
): Promise<RatchetMutationResponse> {
  if (!request || !request.standardId || !request.action) {
    throw createInvalidInputError(
      'Both `standardId` and `action` ("freeze" | "tighten" | "lock-strict") are required.',
      'Pass --standard <id> and --action tighten|freeze|lock-strict.',
    );
  }
  if (request.action !== 'freeze' && request.action !== 'tighten' && request.action !== 'lock-strict') {
    throw createInvalidInputError(
      `Invalid ratchet action "${String(request.action)}".`,
      'Expected "freeze", "tighten", or "lock-strict".',
    );
  }

  const needsKnip = request.standardId.startsWith('knip:');
  const state = await assembleQualityState(env, env.runtimeSettings.defaultWindow, {
    runColdKnip: needsKnip,
  });

  const targetStandard = state.standards.find((s) => s.id === request.standardId);
  if (!targetStandard) {
    throw createInvalidInputError(
      `Unknown standard "${request.standardId}".`,
      'Check `kb quality debt list --json` or `GET /v1/plugins/quality/standards` for active standard IDs.',
    );
  }
  if (
    targetStandard.provider === 'diff-guard' ||
    targetStandard.provider === 'external-ratchet' ||
    targetStandard.status === 'unavailable' ||
    targetStandard.status === 'error'
  ) {
    throw createInvalidInputError(
      `Standard "${request.standardId}" (${targetStandard.status}) cannot be ratcheted.`,
      'Only active builtin, devkit, or knip standards support scoped debt ceilings.',
    );
  }

  const findings = state.findingsByStandardId.get(request.standardId) ?? [];
  const thresholdSnapshot =
    request.standardId === 'budgets:prod-file-error'
      ? state.policy.budgets.prodFileLines.error
      : request.standardId === 'budgets:test-file-error'
        ? state.policy.budgets.testFileLines.error
        : undefined;

  const mutated = applyRatchetMutationToPolicy(state.policy, request.standardId, request.action, findings, {
    reason: request.reason,
    thresholdSnapshot,
  });

  await saveQualityRatchetRecord(
    env,
    request.standardId,
    mutated.nextPolicy.ratchets[request.standardId] ?? null,
  );

  const milestoneType =
    request.action === 'lock-strict'
      ? 'quality.ceiling.locked-strict'
      : request.action === 'tighten'
        ? 'quality.ceiling.tightened'
        : 'quality.ceiling.frozen';

  const milestoneSummary =
    request.action === 'lock-strict'
      ? `Locked "${targetStandard.title}" (${request.standardId}) to Strict (0) — legacy debt ceiling retired`
      : request.action === 'tighten'
        ? `Tightened debt ceiling for "${targetStandard.title}" (${request.standardId}): ${mutated.previousCeiling ?? 0} → ${mutated.newCeiling ?? 0}`
        : `Froze debt ceiling (${mutated.newCeiling ?? 0}) for "${targetStandard.title}" (${request.standardId})${request.reason ? ` — ${request.reason}` : ''}`;

  await publishGovernanceMilestone(env, {
    type: milestoneType,
    standardId: request.standardId,
    referenceLabel: `Inspect ${targetStandard.title}`,
    summary: milestoneSummary,
  });

  return {
    ok: true,
    standardId: request.standardId,
    previousCeiling: mutated.previousCeiling,
    newCeiling: mutated.newCeiling,
    configSection: QUALITY_CONFIG_SECTION,
  };
}

export async function listQualityDebt(
  env: QualityExecutionEnv,
  options?: { kind?: string; zone?: string; limit?: number },
): Promise<QualityDebtListResponse> {
  const rawKind = options?.kind ?? 'all';
  if (rawKind !== 'all' && rawKind !== 'hotspots' && rawKind !== 'ratchets' && rawKind !== 'dead-code') {
    throw createInvalidInputError(
      `Invalid debt kind "${rawKind}". Expected "all", "hotspots", "ratchets", or "dead-code".`,
      'Pass --kind all|hotspots|ratchets|dead-code.',
    );
  }

  const state = await assembleQualityState(env, env.runtimeSettings.defaultWindow, {
    runColdKnip: rawKind === 'dead-code',
  });
  const zoneFilter = options?.zone?.trim() || undefined;
  const items: Omit<QualityDebtItem, 'rank'>[] = [];

  if (rawKind === 'all' || rawKind === 'hotspots') {
    const hotspots = buildHotspotEntries(state.scan.files, state.policy, state.telemetry);
    for (const h of hotspots) {
      if (zoneFilter && h.zoneId !== zoneFilter) {
        continue;
      }
      if (h.budgetStatus === 'within' && h.maxIndent < state.policy.budgets.maxNestingWarn) {
        continue;
      }
      items.push({
        category: 'hotspot',
        path: h.path,
        zoneId: h.zoneId,
        summary: `${h.reasons[0] ?? 'Modularity hotspot'} (pressure ${h.pressureScore})`,
        currentCountOrLines: h.codeLines,
        targetCountOrLines: h.budgetWarn,
        hint: `Decompose ${h.path} below ${h.budgetWarn} code lines.`,
      });
    }
  }

  if (rawKind === 'all' || rawKind === 'ratchets') {
    for (const std of state.standards) {
      if (std.enforcement !== 'ceiling' || std.currentCount === 0) {
        continue;
      }
      for (const v of std.violations) {
        const zMatch = matchZoneForPath(v.path, state.policy.zones);
        if (zoneFilter && zMatch.id !== zoneFilter) {
          continue;
        }
        items.push({
          category: 'ceiling',
          standardId: std.id,
          path: v.path,
          zoneId: zMatch.id,
          summary: `${std.title}: ${v.message}`,
          currentCountOrLines: 1,
          targetCountOrLines: 0,
          hint:
            v.hint ??
            `Resolve violation in ${v.path} and run \`kb quality ratchet update --action tighten --standard ${std.id}\`.`,
        });
      }
    }
  }

  if (rawKind === 'all' || rawKind === 'dead-code') {
    for (const std of state.standards) {
      if (std.provider !== 'knip' || std.currentCount === 0) {
        continue;
      }
      for (const v of std.violations) {
        const zMatch = matchZoneForPath(v.path, state.policy.zones);
        if (zoneFilter && zMatch.id !== zoneFilter) {
          continue;
        }
        items.push({
          category: 'dead-code',
          standardId: std.id,
          path: v.path,
          zoneId: zMatch.id,
          summary: v.message,
          currentCountOrLines: 1,
          targetCountOrLines: 0,
          hint: v.hint ?? `Remove unused item in ${v.path}.`,
        });
      }
    }
  }

  const totalCount = items.length;
  const limit = options?.limit && options.limit > 0 ? Math.min(500, options.limit) : 50;
  const ranked: QualityDebtItem[] = items.slice(0, limit).map((item, idx) => ({
    rank: idx + 1,
    ...item,
  }));

  return {
    kind: rawKind,
    totalCount,
    items: ranked,
  };
}
