import { createHash } from 'node:crypto';
import type { ExecResult } from '@kb-labs/sdk';
import {
  CACHE_KEYS,
  CACHE_TTLS,
  QUALITY_SCAN_LIMITS,
  type AuditDetectorId,
  type AuditDetectorSummary,
  type AuditFinding,
  type AuditResponse,
  type AuditSeverity,
  type AuditSummary,
} from '../contracts/index.js';
import { createInvalidInputError } from '../utils/index.js';
import {
  computeDevkitCacheStamp,
  isCommandNotFound,
  resolveDevkitCommand,
  unwrapDevkitJson,
} from './devkit-provider.js';
import type { QualityExecutionEnv } from './runtime-io.js';
import { withSingleflight } from './singleflight.js';

export const AUDIT_DETECTOR_IDS: readonly AuditDetectorId[] = [
  'dead-checks',
  'uncovered-surface',
  'zone-drift',
  'ci-semantics',
];

export const DEFAULT_AUDIT_BASELINE_PATH = '.kb/devkit-audit-baseline.json';

const VALID_DETECTOR_SET = new Set<string>(AUDIT_DETECTOR_IDS);
const VALID_DETECTOR_STATUSES = new Set<string>(['clean', 'warning', 'error']);
const VALID_SEVERITIES = new Set<string>(['error', 'warning', 'info']);
const UNKNOWN_AUDIT_COMMAND_RE = /unknown command\s+["']?audit["']?/i;

export interface QualityAuditOptions {
  forceRefresh?: boolean;
  only?: string[];
  severity?: AuditSeverity;
  strict?: boolean;
  baseline?: string;
  noBaseline?: boolean;
  includeBaselined?: boolean;
}

interface DevkitAuditPayload {
  ok?: boolean;
  strict?: boolean;
  baselinePath?: string;
  detectors?: AuditDetectorSummary[];
  findings?: AuditFinding[];
  staleBaselineEntries?: string[];
  summary?: Partial<AuditSummary>;
}

function emptyByDetector(): Record<AuditDetectorId, number> {
  return {
    'dead-checks': 0,
    'uncovered-surface': 0,
    'zone-drift': 0,
    'ci-semantics': 0,
  };
}

function emptySummary(): AuditSummary {
  return {
    total: 0,
    errors: 0,
    warnings: 0,
    info: 0,
    baselined: 0,
    staleBaseline: 0,
    detectorsTotal: 0,
    detectorsClean: 0,
    byDetector: emptyByDetector(),
  };
}

function buildFallbackResponse(
  status: 'unavailable' | 'error',
  available: boolean,
  reason: string,
  checkedAt: string,
  scannedSha: string | undefined,
  strict: boolean,
  baselinePath?: string,
): AuditResponse {
  return {
    status,
    available,
    reason,
    checkedAt,
    ...(scannedSha ? { scannedSha } : {}),
    cached: false,
    ok: false,
    strict,
    ...(baselinePath ? { baselinePath } : {}),
    detectors: [],
    findings: [],
    staleBaselineEntries: [],
    summary: emptySummary(),
  };
}

function normalizeDetectorFilter(only?: string[]): AuditDetectorId[] | undefined {
  if (!only || only.length === 0) {
    return undefined;
  }
  const normalized: AuditDetectorId[] = [];
  const seen = new Set<AuditDetectorId>();
  for (const raw of only) {
    const id = raw.trim();
    if (!id) {
      continue;
    }
    if (!VALID_DETECTOR_SET.has(id)) {
      throw createInvalidInputError(
        `Invalid audit detector "${id}". Expected one of: ${AUDIT_DETECTOR_IDS.join(', ')}.`,
        `Pass --only with a comma-separated subset of: ${AUDIT_DETECTOR_IDS.join(',')}.`,
      );
    }
    const typed = id as AuditDetectorId;
    if (!seen.has(typed)) {
      seen.add(typed);
      normalized.push(typed);
    }
  }
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeSeverityFilter(severity?: string): AuditSeverity | undefined {
  if (!severity) {
    return undefined;
  }
  const trimmed = severity.trim();
  if (!VALID_SEVERITIES.has(trimmed)) {
    throw createInvalidInputError(
      `Invalid audit severity "${trimmed}". Expected "error", "warning", or "info".`,
      'Pass --severity error|warning|info.',
    );
  }
  return trimmed as AuditSeverity;
}

function countFindings(findings: AuditFinding[]): {
  errors: number;
  warnings: number;
  info: number;
  baselined: number;
} {
  let errors = 0;
  let warnings = 0;
  let info = 0;
  let baselined = 0;
  for (const f of findings) {
    if (f.baselined) {
      baselined += 1;
      continue;
    }
    if (f.severity === 'error') {
      errors += 1;
    } else if (f.severity === 'warning') {
      warnings += 1;
    } else {
      info += 1;
    }
  }
  return { errors, warnings, info, baselined };
}

function buildDetectorSummary(
  id: AuditDetectorId,
  allMatchedFindings: AuditFinding[],
  includeBaselined: boolean,
): AuditDetectorSummary {
  const counts = countFindings(allMatchedFindings);
  const status: AuditDetectorSummary['status'] =
    counts.errors > 0 ? 'error' : counts.warnings > 0 ? 'warning' : 'clean';
  const findings = includeBaselined
    ? allMatchedFindings
    : allMatchedFindings.filter((f) => !f.baselined);
  return { id, status, ...counts, findings };
}

function summarizeDetectors(
  detectors: AuditDetectorSummary[],
  staleBaselineCount: number,
): AuditSummary {
  const byDetector = emptyByDetector();
  let total = 0;
  let errors = 0;
  let warnings = 0;
  let info = 0;
  let baselined = 0;
  let detectorsClean = 0;

  for (const d of detectors) {
    const activeCount = d.errors + d.warnings + d.info;
    byDetector[d.id] = activeCount;
    total += activeCount;
    errors += d.errors;
    warnings += d.warnings;
    info += d.info;
    baselined += d.baselined;
    if (d.status === 'clean') {
      detectorsClean += 1;
    }
  }

  return {
    total,
    errors,
    warnings,
    info,
    baselined,
    staleBaseline: staleBaselineCount,
    detectorsTotal: detectors.length,
    detectorsClean,
    byDetector,
  };
}

function applyAuditFilters(
  raw: AuditResponse,
  options: {
    only?: AuditDetectorId[];
    severity?: AuditSeverity;
    strict: boolean;
    cached: boolean;
    includeBaselined: boolean;
  },
): AuditResponse {
  if (raw.status !== 'ready') {
    return {
      ...raw,
      cached: options.cached,
      strict: options.strict,
    };
  }

  const allowedDetectors = options.only ? new Set<AuditDetectorId>(options.only) : null;
  const detectorsById = new Map<AuditDetectorId, AuditDetectorSummary>();
  for (const d of raw.detectors) {
    detectorsById.set(d.id, d);
  }

  const orderedIds = AUDIT_DETECTOR_IDS.filter(
    (id) => (!allowedDetectors || allowedDetectors.has(id)) && detectorsById.has(id),
  );

  if (options.only && options.only.length > 0) {
    const missing = options.only.filter((id) => !detectorsById.has(id));
    if (missing.length > 0) {
      return {
        ...buildFallbackResponse(
          'error',
          true,
          `Audit output is missing requested detector(s): ${missing.join(', ')}.`,
          raw.checkedAt,
          raw.scannedSha,
          options.strict,
          raw.baselinePath,
        ),
        cached: options.cached,
      };
    }
  }

  if (orderedIds.length === 0) {
    return {
      ...buildFallbackResponse(
        'error',
        true,
        'Audit output contained no recognized detectors.',
        raw.checkedAt,
        raw.scannedSha,
        options.strict,
        raw.baselinePath,
      ),
      cached: options.cached,
    };
  }

  const filteredDetectors: AuditDetectorSummary[] = [];
  const filteredFindings: AuditFinding[] = [];

  for (const id of orderedIds) {
    const detector = detectorsById.get(id)!;
    const matched = options.severity
      ? detector.findings.filter((f) => f.severity === options.severity)
      : detector.findings;
    const recomputed = buildDetectorSummary(id, matched, options.includeBaselined);
    filteredDetectors.push(recomputed);
    filteredFindings.push(...recomputed.findings);
  }

  const summary = summarizeDetectors(filteredDetectors, raw.staleBaselineEntries.length);

  return {
    ...raw,
    cached: options.cached,
    strict: options.strict,
    ok: summary.errors === 0 && (!options.strict || summary.warnings === 0),
    detectors: filteredDetectors,
    findings: filteredFindings,
    summary,
  };
}

function parseDetectorEntry(entry: unknown): AuditDetectorSummary | null {
  if (!entry || typeof entry !== 'object') {
    return null;
  }
  const d = entry as Partial<AuditDetectorSummary>;
  if (typeof d.id !== 'string' || !VALID_DETECTOR_SET.has(d.id)) {
    return null;
  }
  if (typeof d.status !== 'string' || !VALID_DETECTOR_STATUSES.has(d.status)) {
    return null;
  }
  const findings = Array.isArray(d.findings) ? d.findings : [];
  const counts = countFindings(findings);
  return {
    id: d.id,
    status: d.status,
    errors: d.errors ?? counts.errors,
    warnings: d.warnings ?? counts.warnings,
    info: d.info ?? counts.info,
    baselined: d.baselined ?? counts.baselined,
    findings,
  };
}

function normalizeAuditPayload(
  payload: DevkitAuditPayload,
  checkedAt: string,
  scannedSha: string | undefined,
  strict: boolean,
): AuditResponse {
  if (!Array.isArray(payload.detectors)) {
    return buildFallbackResponse(
      'error',
      true,
      'kb-devkit audit returned malformed payload without detectors array.',
      checkedAt,
      scannedSha,
      strict,
      payload.baselinePath,
    );
  }

  const rawFindings = Array.isArray(payload.findings) ? payload.findings : [];
  if (payload.detectors.length === 0 && rawFindings.length > 0) {
    return buildFallbackResponse(
      'error',
      true,
      'kb-devkit audit returned findings without detector summaries.',
      checkedAt,
      scannedSha,
      strict,
      payload.baselinePath,
    );
  }

  const detectorsById = new Map<AuditDetectorId, AuditDetectorSummary>();
  for (const rawEntry of payload.detectors) {
    const parsed = parseDetectorEntry(rawEntry);
    if (!parsed) {
      return buildFallbackResponse(
        'error',
        true,
        'kb-devkit audit returned an unrecognized or malformed detector entry.',
        checkedAt,
        scannedSha,
        strict,
        payload.baselinePath,
      );
    }
    detectorsById.set(parsed.id, parsed);
  }

  // Only emit detectors actually returned by kb-devkit; never fabricate missing ones as clean.
  const detectors: AuditDetectorSummary[] = AUDIT_DETECTOR_IDS.flatMap((id) => {
    const found = detectorsById.get(id);
    return found ? [found] : [];
  });

  const findings = Array.isArray(payload.findings)
    ? payload.findings
    : detectors.flatMap((d) => d.findings);
  const staleBaselineEntries = Array.isArray(payload.staleBaselineEntries)
    ? payload.staleBaselineEntries
    : [];

  const summary = summarizeDetectors(detectors, staleBaselineEntries.length);
  const effectiveStrict = Boolean(payload.strict);
  const ok =
    typeof payload.ok === 'boolean'
      ? payload.ok
      : summary.errors === 0 && (!effectiveStrict || summary.warnings === 0);

  return {
    status: 'ready',
    available: true,
    checkedAt,
    ...(scannedSha ? { scannedSha } : {}),
    cached: false,
    ok,
    strict: effectiveStrict,
    ...(payload.baselinePath ? { baselinePath: payload.baselinePath } : {}),
    detectors,
    findings,
    staleBaselineEntries,
    summary,
  };
}

function buildAuditArgs(options: {
  strict: boolean;
  baseline?: string;
  noBaseline?: boolean;
}): string[] {
  const args = ['audit'];
  if (options.noBaseline) {
    args.push('--no-baseline');
  } else if (options.baseline) {
    args.push('--baseline', options.baseline);
  }
  if (options.strict && (options.baseline || options.noBaseline)) {
    args.push('--strict');
  }
  args.push('--json');
  return args;
}

function interpretAuditOutput(
  res: ExecResult,
  checkedAt: string,
  headSha: string | undefined,
  options: { strict: boolean; baseline?: string },
): AuditResponse {
  if (isCommandNotFound(res.stderr, res.code)) {
    return buildFallbackResponse(
      'unavailable',
      false,
      'kb-devkit binary is not installed in PATH.',
      checkedAt,
      headSha,
      options.strict,
      options.baseline,
    );
  }

  if (UNKNOWN_AUDIT_COMMAND_RE.test(`${res.stderr}\n${res.stdout}`)) {
    return buildFallbackResponse(
      'unavailable',
      false,
      'Installed kb-devkit version does not support the audit command.',
      checkedAt,
      headSha,
      options.strict,
      options.baseline,
    );
  }

  const parsed = unwrapDevkitJson<DevkitAuditPayload>(res.stdout);
  if (!parsed) {
    return buildFallbackResponse(
      'error',
      true,
      res.stderr.trim() || `kb-devkit audit exited with code ${res.code} without JSON output.`,
      checkedAt,
      headSha,
      options.strict,
      options.baseline,
    );
  }

  if (!parsed.ok && parsed.errorCode !== 'KB_DEVKIT_AUDIT_FAILED') {
    const unavailable = Boolean(
      parsed.errorMessage && UNKNOWN_AUDIT_COMMAND_RE.test(parsed.errorMessage),
    );
    return buildFallbackResponse(
      unavailable ? 'unavailable' : 'error',
      !unavailable,
      unavailable
        ? 'Installed kb-devkit version does not support the audit command.'
        : (parsed.errorMessage ?? `kb-devkit audit failed (${parsed.errorCode ?? 'ERROR'}).`),
      checkedAt,
      headSha,
      options.strict,
      options.baseline,
    );
  }

  if (!parsed.data) {
    return buildFallbackResponse(
      'error',
      true,
      parsed.errorMessage ?? 'kb-devkit audit returned empty payload.',
      checkedAt,
      headSha,
      options.strict,
      options.baseline,
    );
  }

  return normalizeAuditPayload(parsed.data, checkedAt, headSha, options.strict);
}

async function executeDevkitAudit(
  env: QualityExecutionEnv,
  headSha: string | undefined,
  options: { strict: boolean; baseline?: string; noBaseline?: boolean },
): Promise<AuditResponse> {
  const bin = await resolveDevkitCommand(env);
  const checkedAt = new Date().toISOString();
  const args = buildAuditArgs(options);

  try {
    const res = await env.shell.exec(bin, args, {
      cwd: env.cwd,
      timeout: QUALITY_SCAN_LIMITS.DEVKIT_TIMEOUT_MS,
      maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
    });
    return interpretAuditOutput(res, checkedAt, headSha, options);
  } catch (err) {
    if (isCommandNotFound('', -1, err)) {
      return buildFallbackResponse(
        'unavailable',
        false,
        'kb-devkit binary is not installed in PATH.',
        checkedAt,
        headSha,
        options.strict,
        options.baseline,
      );
    }
    return buildFallbackResponse(
      'error',
      true,
      err instanceof Error ? err.message : String(err),
      checkedAt,
      headSha,
      options.strict,
      options.baseline,
    );
  }
}

export async function computeAuditCacheStamp(
  env: QualityExecutionEnv,
  headSha: string | undefined,
): Promise<string> {
  const baseStamp = await computeDevkitCacheStamp(env, headSha);
  let baselineHash = 'no-baseline';
  try {
    if (await env.fs.exists(DEFAULT_AUDIT_BASELINE_PATH)) {
      const content = await env.fs.readFile(DEFAULT_AUDIT_BASELINE_PATH);
      baselineHash = createHash('sha1').update(content).digest('hex').slice(0, 16);
    }
  } catch {
    baselineHash = 'unreadable-baseline';
  }
  return createHash('sha1')
    .update(baseStamp)
    .update('\0')
    .update(baselineHash)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Thin pass-through wrapper around `kb-devkit audit --json`.
 * Never duplicates detector logic; caches the full report per workspace + baseline stamp.
 */
export async function getQualityAudit(
  env: QualityExecutionEnv,
  options?: QualityAuditOptions,
): Promise<AuditResponse> {
  const only = normalizeDetectorFilter(options?.only);
  const severity = normalizeSeverityFilter(options?.severity);
  const strict = Boolean(options?.strict);
  const noBaseline = Boolean(options?.noBaseline);
  const baseline = noBaseline ? undefined : options?.baseline?.trim() || undefined;
  const includeBaselined = Boolean(options?.includeBaselined);
  const forceRefresh = Boolean(options?.forceRefresh);

  const headRes = await env.shell
    .exec('git', ['rev-parse', 'HEAD'], { cwd: env.cwd, timeout: 5_000 })
    .catch(() => null);
  const headSha = headRes?.ok && headRes.stdout.trim() ? headRes.stdout.trim() : undefined;

  const hasDevkitYaml = await env.fs.exists('devkit.yaml').catch(() => false);
  if (!hasDevkitYaml) {
    return buildFallbackResponse(
      'unavailable',
      false,
      'No devkit.yaml found in workspace root.',
      new Date().toISOString(),
      headSha,
      strict,
      baseline,
    );
  }

  if (baseline || noBaseline) {
    const raw = await executeDevkitAudit(env, headSha, { strict, baseline, noBaseline });
    return applyAuditFilters(raw, { only, severity, strict, cached: false, includeBaselined });
  }

  const stamp = await computeAuditCacheStamp(env, headSha);
  const cacheKey = `${CACHE_KEYS.DEVKIT_AUDIT}:${stamp}`;

  if (forceRefresh) {
    await env.cache?.delete(cacheKey).catch(() => undefined);
  } else if (env.cache) {
    const cached = await env.cache.get<AuditResponse>(cacheKey).catch(() => null);
    if (
      cached &&
      cached.status === 'ready' &&
      (!headSha || !cached.scannedSha || cached.scannedSha === headSha)
    ) {
      return applyAuditFilters(cached, { only, severity, strict, cached: true, includeBaselined });
    }
  }

  const raw = await withSingleflight(env.cache, `devkit-audit:${stamp}`, cacheKey, async () => {
    const fresh = await executeDevkitAudit(env, headSha, { strict: false });
    if (fresh.status === 'ready') {
      await env.cache?.set(cacheKey, fresh, CACHE_TTLS.DEVKIT_MS).catch(() => undefined);
    }
    return fresh;
  });

  return applyAuditFilters(raw, { only, severity, strict, cached: false, includeBaselined });
}
