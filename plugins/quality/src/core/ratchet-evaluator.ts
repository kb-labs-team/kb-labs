import { parseJsonc } from '@kb-labs/sdk';
import {
  type CodebaseClassification,
  type DebtCeilingSummary,
  type ExternalRatchetBridge,
  type FileRole,
  type ProviderId,
  type QualityPolicy,
  type QualityStandardEntry,
  type ScopedRatchetRecord,
  type SettingsPreviewRequest,
  type SettingsPreviewResponse,
  type SettingsPreviewTransition,
  type StandardDomain,
  type StandardViolationItem,
} from '../contracts/index.js';
import { createInvalidInputError, toPosixPath } from '../utils/index.js';
import { normalizeQualityPolicy, validateModularityBudgets } from './policy-store.js';
import type { QualityExecutionEnv } from './runtime-io.js';

export interface RawStandardFinding {
  key: string;
  scopeKey: string;
  kind: StandardViolationItem['kind'];
  path: string;
  line?: number;
  symbol?: string;
  dependency?: string;
  workspace?: string;
  message: string;
  hint?: string;
}

export interface BuildStandardDescriptor {
  id: string;
  domain: StandardDomain;
  title: string;
  rationale: string;
  provider: ProviderId;
  findings: RawStandardFinding[];
  ratchet?: ScopedRatchetRecord;
  lastCheckedAt?: string;
  scannedSha?: string;
}

export function evaluateScopedStandard(desc: BuildStandardDescriptor): QualityStandardEntry {
  const { id, domain, title, rationale, provider, findings, ratchet, lastCheckedAt, scannedSha } = desc;
  const currentCount = findings.length;

  const currentByScope = new Map<string, number>();
  for (const finding of findings) {
    currentByScope.set(finding.scopeKey, (currentByScope.get(finding.scopeKey) ?? 0) + 1);
  }

  const remainingAllowanceByScope = new Map<string, number>();
  if (ratchet && ratchet.granularity === 'scoped') {
    for (const [scopeKey, allowed] of Object.entries(ratchet.entries)) {
      remainingAllowanceByScope.set(scopeKey, allowed);
    }
  }

  let remainingTotalAllowance = ratchet ? ratchet.ceilingTotal : 0;
  let newBreachCount = 0;

  const violations: StandardViolationItem[] = findings.map((f) => {
    let underCeiling = false;
    if (ratchet) {
      if (ratchet.granularity === 'scoped') {
        const rem = remainingAllowanceByScope.get(f.scopeKey) ?? 0;
        if (rem > 0) {
          underCeiling = true;
          remainingAllowanceByScope.set(f.scopeKey, rem - 1);
        } else {
          newBreachCount += 1;
        }
      } else if (remainingTotalAllowance > 0) {
        underCeiling = true;
        remainingTotalAllowance -= 1;
      } else {
        newBreachCount += 1;
      }
    } else {
      newBreachCount += 1;
    }

    return {
      key: f.key,
      kind: f.kind,
      path: f.path,
      ...(f.line !== undefined ? { line: f.line } : {}),
      ...(f.symbol ? { symbol: f.symbol } : {}),
      ...(f.dependency ? { dependency: f.dependency } : {}),
      ...(f.workspace ? { workspace: f.workspace } : {}),
      underCeiling,
      message: f.message,
      ...(f.hint ? { hint: f.hint } : {}),
    };
  });

  let enforcement: QualityStandardEntry['enforcement'] = 'strict';
  let status: QualityStandardEntry['status'] = currentCount === 0 ? 'met' : 'breached';
  let ceilingCount: number | null = null;
  let initialCount: number | null = null;
  let canFreeze = currentCount > 0;
  let canTighten = false;
  let canLockStrict = false;

  if (ratchet) {
    enforcement = 'ceiling';
    ceilingCount = ratchet.ceilingTotal;
    initialCount = ratchet.initialTotal;
    if (newBreachCount > 0) {
      status = 'breached';
      canFreeze = true;
    } else if (currentCount === 0) {
      status = 'met';
      canFreeze = false;
      canLockStrict = true;
      canTighten = ratchet.ceilingTotal > 0;
    } else {
      status = 'under-ceiling';
      canFreeze = false;
      const anyScopeReduced =
        ratchet.granularity === 'scoped'
          ? Object.entries(ratchet.entries).some(([scopeKey, allowed]) => (currentByScope.get(scopeKey) ?? 0) < allowed)
          : currentCount < ratchet.ceilingTotal;
      canTighten = currentCount < ratchet.ceilingTotal || anyScopeReduced;
      canLockStrict = false;
    }
  }

  const topPaths = violations
    .slice(0, 5)
    .map((v) => `- ${v.path}${v.line ? `:${v.line}` : ''}: ${v.message}`)
    .join('\n');

  const agentBrief =
    violations.length === 0
      ? `Standard "${title}" (${id}) has 0 violations.`
      : `Resolve violations for "${title}" (${id}, ${currentCount} current${ceilingCount !== null ? `, ceiling ${ceilingCount}` : ''}):\n${topPaths}`;

  return {
    id,
    domain,
    title,
    rationale,
    provider,
    enforcement,
    status,
    currentCount,
    ceilingCount,
    initialCount,
    newBreachCount,
    canFreeze,
    canTighten,
    canLockStrict,
    ...(lastCheckedAt ? { lastCheckedAt } : {}),
    ...(scannedSha ? { scannedSha } : {}),
    violations,
    agentBrief,
  };
}

export async function evaluateExternalRatchetBridges(
  env: QualityExecutionEnv,
  bridges: ExternalRatchetBridge[],
): Promise<QualityStandardEntry[]> {
  const entries: QualityStandardEntry[] = [];

  for (const bridge of bridges) {
    const relPath = toPosixPath(bridge.path);
    const domain: StandardDomain = bridge.domain ?? 'conventions';
    const fieldName = bridge.field ?? 'entries';

    try {
      const exists = await env.fs.exists(relPath);
      if (!exists) {
        if (bridge.optional) {
          continue;
        }
        entries.push({
          id: bridge.id,
          domain,
          title: bridge.title,
          rationale: bridge.rationale ?? `External shrink-only baseline tracked in ${relPath}.`,
          provider: 'external-ratchet',
          enforcement: 'unavailable',
          status: 'unavailable',
          currentCount: 0,
          ceilingCount: null,
          initialCount: bridge.initialTotal ?? null,
          newBreachCount: 0,
          canFreeze: false,
          canTighten: false,
          canLockStrict: false,
          errorMessage: `Baseline file not found: ${relPath}`,
          violations: [],
          agentBrief: `External baseline file ${relPath} is not present in this workspace.`,
        });
        continue;
      }

      const text = await env.fs.readFile(relPath, 'utf-8');
      const parsed = parseJsonc(text) as Record<string, unknown>;
      const container = parsed && typeof parsed === 'object' ? parsed[fieldName] : undefined;
      const violations: StandardViolationItem[] = [];
      let currentCount = 0;

      if (bridge.adapter === 'metric-map' && container && typeof container === 'object' && !Array.isArray(container)) {
        for (const [entryPath, rawMetrics] of Object.entries(container as Record<string, unknown>).sort(([a], [b]) =>
          a.localeCompare(b),
        )) {
          let entrySum = 0;
          const details: string[] = [];
          if (typeof rawMetrics === 'number' && rawMetrics > 0) {
            entrySum = rawMetrics;
            details.push(`count=${rawMetrics}`);
          } else if (rawMetrics && typeof rawMetrics === 'object') {
            for (const [metricKey, val] of Object.entries(rawMetrics as Record<string, unknown>)) {
              if (typeof val === 'number' && val > 0) {
                entrySum += val;
                details.push(`${metricKey}=${val}`);
              }
            }
          }
          if (entrySum > 0) {
            currentCount += entrySum;
            violations.push({
              key: `${bridge.id}:${entryPath}`,
              kind: 'file',
              path: entryPath,
              underCeiling: true,
              message: `${bridge.title}: ${entrySum} baseline item(s) (${details.join(', ')})`,
              hint: `Burn down legacy exceptions in ${entryPath} and shrink ${relPath}.`,
            });
          }
        }
      } else if (
        bridge.adapter === 'array-map' &&
        container &&
        typeof container === 'object' &&
        !Array.isArray(container)
      ) {
        for (const [scopeKey, rawList] of Object.entries(container as Record<string, unknown>).sort(([a], [b]) =>
          a.localeCompare(b),
        )) {
          if (Array.isArray(rawList) && rawList.length > 0) {
            currentCount += rawList.length;
            violations.push({
              key: `${bridge.id}:${scopeKey}`,
              kind: 'package',
              path: scopeKey,
              underCeiling: true,
              message: `${bridge.title}: ${rawList.length} item(s) (${rawList.slice(0, 3).map(String).join(', ')})`,
              hint: `Cover remaining items for ${scopeKey} and remove them from ${relPath}.`,
            });
          }
        }
      } else if (bridge.adapter === 'array-field' && Array.isArray(container)) {
        currentCount = container.length;
        container.forEach((rawItem, idx) => {
          if (typeof rawItem === 'string') {
            violations.push({
              key: `${bridge.id}:${rawItem}:${idx}`,
              kind: 'file',
              path: rawItem,
              underCeiling: true,
              message: `${bridge.title}: ${rawItem}`,
              hint: `Eliminate baseline entry "${rawItem}" in ${relPath}.`,
            });
          } else if (rawItem && typeof rawItem === 'object') {
            const obj = rawItem as Record<string, unknown>;
            const itemPath =
              (typeof obj.file === 'string' && obj.file) ||
              (typeof obj.package === 'string' && obj.package) ||
              (typeof obj.id === 'string' && obj.id) ||
              (typeof obj.target === 'string' && obj.target) ||
              relPath;
            const descParts = [obj.rule, obj.package, obj.target, obj.id, obj.reason].filter(
              (v): v is string => typeof v === 'string' && v.length > 0,
            );
            violations.push({
              key: `${bridge.id}:${itemPath}:${idx}`,
              kind: 'file',
              path: itemPath,
              underCeiling: true,
              message: `${bridge.title}: ${descParts.join(' · ') || itemPath}`,
              hint: `Resolve this exception and remove it from ${relPath}.`,
            });
          }
        });
      }

      const initialCount = Math.max(bridge.initialTotal ?? currentCount, currentCount);
      entries.push({
        id: bridge.id,
        domain,
        title: bridge.title,
        rationale: bridge.rationale ?? `External shrink-only baseline tracked in ${relPath}.`,
        provider: 'external-ratchet',
        enforcement: 'ceiling',
        status: currentCount === 0 ? 'met' : 'under-ceiling',
        currentCount,
        ceilingCount: currentCount,
        initialCount,
        newBreachCount: 0,
        canFreeze: false,
        canTighten: false,
        canLockStrict: false,
        violations,
        agentBrief:
          currentCount === 0
            ? `${bridge.title} (${relPath}) has burned down to 0.`
            : `Burn down ${currentCount} remaining item(s) tracked in ${relPath} (${bridge.title}).`,
      });
    } catch (err) {
      entries.push({
        id: bridge.id,
        domain,
        title: bridge.title,
        rationale: bridge.rationale ?? `External shrink-only baseline tracked in ${relPath}.`,
        provider: 'external-ratchet',
        enforcement: 'unavailable',
        status: 'error',
        currentCount: 0,
        ceilingCount: null,
        initialCount: bridge.initialTotal ?? null,
        newBreachCount: 0,
        canFreeze: false,
        canTighten: false,
        canLockStrict: false,
        errorMessage: err instanceof Error ? err.message : String(err),
        violations: [],
        agentBrief: `Failed to parse external baseline ${relPath}.`,
      });
    }
  }

  return entries;
}

export function buildDebtCeilingSummaries(standards: QualityStandardEntry[]): DebtCeilingSummary[] {
  const summaries: DebtCeilingSummary[] = [];
  for (const std of standards) {
    if (std.enforcement !== 'ceiling' || std.ceilingCount === null) {
      continue;
    }
    const initialCount = std.initialCount ?? std.ceilingCount;
    let status: DebtCeilingSummary['status'];
    if (std.newBreachCount > 0 || std.status === 'breached') {
      status = 'breached';
    } else if (std.currentCount === 0) {
      status = 'zero-reached';
    } else if (std.currentCount < initialCount || std.currentCount < std.ceilingCount) {
      status = 'burning-down';
    } else {
      status = 'at-ceiling';
    }
    summaries.push({
      standardId: std.id,
      title: std.title,
      domain: std.domain,
      provider: std.provider,
      currentCount: std.currentCount,
      ceilingCount: std.ceilingCount,
      initialCount,
      status,
    });
  }

  const order: Record<DebtCeilingSummary['status'], number> = {
    breached: 0,
    'at-ceiling': 1,
    'burning-down': 2,
    'zero-reached': 3,
  };
  return summaries.sort(
    (a, b) =>
      order[a.status] - order[b.status] ||
      b.currentCount - a.currentCount ||
      a.standardId.localeCompare(b.standardId),
  );
}

export interface PreviewableFile {
  path: string;
  role: FileRole;
  codeLines: number;
}

export function computeBudgetPreview(
  files: PreviewableFile[],
  currentPolicy: QualityPolicy,
  request: SettingsPreviewRequest,
  reclassifyRole?: (path: string, classification: CodebaseClassification) => FileRole,
): SettingsPreviewResponse {
  validateModularityBudgets(request.budgets);

  const effectiveClassification = request.classification ?? currentPolicy.classification;
  let totalProdFiles = 0;
  let totalTestFiles = 0;
  let prodWarnCount = 0;
  let prodErrorCount = 0;
  let testWarnCount = 0;
  let testErrorCount = 0;
  let currentProdErrorCount = 0;

  for (const file of files) {
    const role =
      request.classification && reclassifyRole ? reclassifyRole(file.path, effectiveClassification) : file.role;
    if (role === 'prod') {
      totalProdFiles += 1;
      if (file.codeLines >= request.budgets.prodFileLines.error) {
        prodErrorCount += 1;
      } else if (file.codeLines >= request.budgets.prodFileLines.warn) {
        prodWarnCount += 1;
      }
    } else if (role === 'test') {
      totalTestFiles += 1;
      if (file.codeLines >= request.budgets.testFileLines.error) {
        testErrorCount += 1;
      } else if (file.codeLines >= request.budgets.testFileLines.warn) {
        testWarnCount += 1;
      }
    }

    if (file.role === 'prod' && file.codeLines >= currentPolicy.budgets.prodFileLines.error) {
      currentProdErrorCount += 1;
    }
  }

  const existingRatchet = currentPolicy.ratchets['budgets:prod-file-error'];
  const existingProdCeiling = existingRatchet ? existingRatchet.ceilingTotal : null;
  const deltaFiles = prodErrorCount - currentProdErrorCount;
  const loweredThreshold = request.budgets.prodFileLines.error < currentPolicy.budgets.prodFileLines.error;

  let transition: SettingsPreviewTransition = {
    kind: 'none',
    recommendedCeiling: existingProdCeiling ?? 0,
    deltaFiles,
  };

  if (prodErrorCount === 0 && existingProdCeiling !== null && existingProdCeiling > 0) {
    transition = { kind: 'offer-lock-strict', recommendedCeiling: 0, deltaFiles };
  } else if (prodErrorCount > 0 && existingProdCeiling !== null && prodErrorCount < existingProdCeiling) {
    transition = { kind: 'offer-tighten', recommendedCeiling: prodErrorCount, deltaFiles };
  } else if (
    prodErrorCount > 0 &&
    ((existingProdCeiling !== null && prodErrorCount > existingProdCeiling) ||
      (existingProdCeiling === null && (prodErrorCount > currentProdErrorCount || loweredThreshold)))
  ) {
    transition = { kind: 'offer-freeze', recommendedCeiling: prodErrorCount, deltaFiles };
  }

  return {
    totalProdFiles,
    totalTestFiles,
    prodWarnCount,
    prodErrorCount,
    testWarnCount,
    testErrorCount,
    currentProdErrorCount,
    existingProdCeiling,
    transition,
  };
}

export function applyRatchetMutationToPolicy(
  policy: QualityPolicy,
  standardId: string,
  action: 'freeze' | 'tighten' | 'lock-strict',
  findings: RawStandardFinding[],
  options?: { reason?: string; thresholdSnapshot?: number; nowIso?: string },
): { nextPolicy: QualityPolicy; previousCeiling: number | null; newCeiling: number | null } {
  const nextPolicy = normalizeQualityPolicy(policy);
  const existing = nextPolicy.ratchets[standardId];
  const previousCeiling = existing ? existing.ceilingTotal : null;
  const nowIso = options?.nowIso ?? new Date().toISOString();

  const currentByScope = new Map<string, number>();
  for (const finding of findings) {
    currentByScope.set(finding.scopeKey, (currentByScope.get(finding.scopeKey) ?? 0) + 1);
  }
  const currentTotal = findings.length;

  if (action === 'lock-strict') {
    if (currentTotal > 0) {
      throw createInvalidInputError(
        `Cannot lock standard "${standardId}" to strict (0): ${currentTotal} violation(s) still remain.`,
        'Eliminate the remaining violations before locking strict (0), or use tighten instead.',
      );
    }
    delete nextPolicy.ratchets[standardId];
    return { nextPolicy, previousCeiling, newCeiling: 0 };
  }

  if (action === 'freeze') {
    if (currentTotal === 0) {
      delete nextPolicy.ratchets[standardId];
      return { nextPolicy, previousCeiling, newCeiling: 0 };
    }

    const sortedEntries: Record<string, number> = {};
    for (const [scopeKey, count] of [...currentByScope.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (count > 0) {
        sortedEntries[scopeKey] = count;
      }
    }
    const initialTotal = existing ? Math.max(existing.initialTotal, currentTotal) : currentTotal;
    nextPolicy.ratchets[standardId] = {
      granularity: 'scoped',
      initialTotal,
      ceilingTotal: currentTotal,
      lockedAt: nowIso,
      ...(options?.reason ? { reason: options.reason } : existing?.reason ? { reason: existing.reason } : {}),
      ...(options?.thresholdSnapshot !== undefined
        ? { thresholdSnapshot: options.thresholdSnapshot }
        : existing?.thresholdSnapshot !== undefined
          ? { thresholdSnapshot: existing.thresholdSnapshot }
          : {}),
      entries: sortedEntries,
    };
    return { nextPolicy, previousCeiling, newCeiling: currentTotal };
  }

  if (!existing) {
    throw createInvalidInputError(
      `Standard "${standardId}" does not have an active debt ceiling to tighten.`,
      'Freeze an initial ceiling first (requires manage permission) or keep the standard strict.',
    );
  }

  for (const [scopeKey, count] of currentByScope.entries()) {
    const allowed = existing.granularity === 'scoped' ? (existing.entries[scopeKey] ?? 0) : existing.ceilingTotal;
    if (count > allowed) {
      throw createInvalidInputError(
        `Cannot tighten "${standardId}" while "${scopeKey}" breaches its scoped ceiling (${count} > ${allowed}).`,
        'Fix the new breach in the unlisted/exceeding path first, then rerun tighten.',
      );
    }
  }

  const tightenedEntries: Record<string, number> = {};
  let tightenedTotal = 0;

  if (existing.granularity === 'scoped') {
    for (const [scopeKey, prevAllowed] of Object.entries(existing.entries).sort(([a], [b]) => a.localeCompare(b))) {
      const nextCount = Math.min(prevAllowed, currentByScope.get(scopeKey) ?? 0);
      if (nextCount > 0) {
        tightenedEntries[scopeKey] = nextCount;
        tightenedTotal += nextCount;
      }
    }
  } else {
    tightenedTotal = Math.min(existing.ceilingTotal, currentTotal);
  }

  nextPolicy.ratchets[standardId] = {
    ...existing,
    ceilingTotal: tightenedTotal,
    lockedAt: nowIso,
    ...(options?.reason ? { reason: options.reason } : {}),
    entries: tightenedEntries,
  };

  return { nextPolicy, previousCeiling, newCeiling: tightenedTotal };
}
