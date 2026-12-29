import {
  QUALITY_SCAN_LIMITS,
  type QualityDiffDiagnostic,
  type QualityDiffResponse,
} from '../contracts/index.js';
import { createInvalidInputError, toPosixPath } from '../utils/index.js';
import { runTargetedDevkitPackageCheck } from './devkit-provider.js';
import { loadQualityPolicy } from './policy-store.js';
import {
  evaluateBuiltinArchitecture,
  evaluateDiffGuardsOnAddedLines,
  extractPolyglotImports,
  matchZoneForPath,
} from './polyglot-imports.js';
import type { QualityExecutionEnv } from './runtime-io.js';
import {
  classifyFileRole,
  detectLanguage,
  isHardSkippedPath,
  scanBufferMetrics,
  scanWorkspaceFiles,
  type ScannedWorkspaceFile,
} from './scanner.js';

const GIT_EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export interface DiffEvaluateOptions {
  baseRef?: string;
  stagedOnly?: boolean;
  strict?: boolean;
}

interface ChangedFileRecord {
  status: 'A' | 'M' | 'R' | 'C' | 'D';
  oldPath: string;
  newPath: string;
  isUntracked?: boolean;
}

function normalizeCandidateRef(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('...')) {
    return trimmed.split('...')[0]!.trim();
  }
  if (trimmed.includes('..')) {
    return trimmed.split('..')[0]!.trim();
  }
  return trimmed;
}

async function resolveDiffBase(
  env: QualityExecutionEnv,
  explicitBase: string | undefined,
  stagedOnly: boolean,
): Promise<{ baseRef: string; mergeBaseSha?: string; headSha?: string }> {
  const headRes = await env.shell.exec('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: env.cwd,
    timeout: 5_000,
  });
  const headSha = headRes.ok && headRes.stdout.trim() ? headRes.stdout.trim() : undefined;

  if (!headSha) {
    return {
      baseRef: GIT_EMPTY_TREE_SHA,
      mergeBaseSha: GIT_EMPTY_TREE_SHA,
    };
  }

  if (explicitBase && explicitBase.trim()) {
    const candidate = normalizeCandidateRef(explicitBase);
    const mb = await env.shell.exec('git', ['merge-base', 'HEAD', candidate], { cwd: env.cwd, timeout: 5_000 });
    if (mb.ok && mb.stdout.trim()) {
      return { baseRef: candidate, mergeBaseSha: mb.stdout.trim(), headSha };
    }
    const rev = await env.shell.exec('git', ['rev-parse', '--verify', candidate], { cwd: env.cwd, timeout: 5_000 });
    if (rev.ok && rev.stdout.trim()) {
      return { baseRef: candidate, mergeBaseSha: rev.stdout.trim(), headSha };
    }
    throw createInvalidInputError(
      `Cannot resolve diff base ref "${explicitBase}".`,
      'Pass a valid Git branch, tag, or commit SHA to `--base`.',
    );
  }

  if (stagedOnly) {
    return { baseRef: 'HEAD', mergeBaseSha: headSha, headSha };
  }

  const branchRes = await env.shell.exec('git', ['symbolic-ref', '--short', '-q', 'HEAD'], {
    cwd: env.cwd,
    timeout: 5_000,
  });
  const currentBranch = branchRes.ok ? branchRes.stdout.trim() : '';

  const envBase = env.env('KB_DEVKIT_BASE_REF');
  const candidates: string[] = [];
  if (envBase && envBase.trim()) {
    candidates.push(normalizeCandidateRef(envBase));
  }
  candidates.push('origin/HEAD', 'origin/main', 'origin/master', 'main', 'master');

  for (const ref of candidates) {
    const verify = await env.shell.exec('git', ['rev-parse', '--verify', '--quiet', ref], {
      cwd: env.cwd,
      timeout: 5_000,
    });
    if (!verify.ok || !verify.stdout.trim()) {
      continue;
    }
    const mb = await env.shell.exec('git', ['merge-base', 'HEAD', ref], { cwd: env.cwd, timeout: 5_000 });
    const mbSha = mb.ok ? mb.stdout.trim() : '';
    if (!mbSha) {
      continue;
    }
    const isDifferentRefFromCurrentBranch = ref.startsWith('origin/') || (currentBranch !== '' && ref !== currentBranch);
    if (mbSha !== headSha || isDifferentRefFromCurrentBranch) {
      return { baseRef: ref, mergeBaseSha: mbSha, headSha };
    }
  }

  // Check if working tree or index has uncommitted/untracked changes vs HEAD
  const wtStatus = await env.shell.exec('git', ['status', '--porcelain'], { cwd: env.cwd, timeout: 5_000 });
  if (wtStatus.ok && wtStatus.stdout.trim().length > 0) {
    return { baseRef: 'HEAD', mergeBaseSha: headSha, headSha };
  }

  // Clean working tree on local branch without remote: check last commit against HEAD~1 if it exists
  const prevRes = await env.shell.exec('git', ['rev-parse', '--verify', '--quiet', 'HEAD~1'], {
    cwd: env.cwd,
    timeout: 5_000,
  });
  if (prevRes.ok && prevRes.stdout.trim()) {
    return { baseRef: 'HEAD~1', mergeBaseSha: prevRes.stdout.trim(), headSha };
  }

  return { baseRef: 'HEAD', mergeBaseSha: headSha, headSha };
}

function parseNameStatusOutput(stdout: string): ChangedFileRecord[] {
  const records: ChangedFileRecord[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const parts = line.split('\t');
    const code = parts[0] ?? '';
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = toPosixPath(parts[1] ?? '');
      const newPath = toPosixPath(parts[2] ?? '');
      if (newPath) {
        records.push({
          status: code.startsWith('R') ? 'R' : 'C',
          oldPath: oldPath || newPath,
          newPath,
        });
      }
    } else if (code.startsWith('A') || code.startsWith('M') || code.startsWith('T')) {
      const p = toPosixPath(parts[1] ?? '');
      if (p) {
        records.push({
          status: code.startsWith('A') ? 'A' : 'M',
          oldPath: p,
          newPath: p,
        });
      }
    } else if (code.startsWith('D')) {
      const p = toPosixPath(parts[1] ?? '');
      if (p) {
        records.push({
          status: 'D',
          oldPath: p,
          newPath: p,
        });
      }
    }
  }
  return records;
}

function parseUnifiedZeroAddedLines(diffStdout: string): Map<string, Array<{ line: number; content: string }>> {
  const addedByFile = new Map<string, Array<{ line: number; content: string }>>();
  let currentFile: string | null = null;
  let currentNewLine = 0;

  for (const rawLine of diffStdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('diff --git ')) {
      currentFile = null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      if (target === '/dev/null') {
        currentFile = null;
      } else {
        currentFile = toPosixPath(target.startsWith('b/') ? target.slice(2) : target);
      }
      continue;
    }
    if (line.startsWith('@@ ')) {
      const match = /\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
      if (match?.[1]) {
        currentNewLine = Number.parseInt(match[1], 10);
      }
      continue;
    }
    if (!currentFile) {
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      let arr = addedByFile.get(currentFile);
      if (!arr) {
        arr = [];
        addedByFile.set(currentFile, arr);
      }
      arr.push({
        line: currentNewLine,
        content: line.slice(1),
      });
      currentNewLine += 1;
    }
  }

  return addedByFile;
}

async function readGitBlobMetrics(
  env: QualityExecutionEnv,
  spec: string,
  language: string,
): Promise<{ exists: boolean; codeLines: number; maxIndent: number; text: string }> {
  const res = await env.shell
    .exec('git', ['show', spec], {
      cwd: env.cwd,
      maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
      timeout: 10_000,
    })
    .catch(() => null);

  if (!res || !res.ok) {
    return { exists: false, codeLines: 0, maxIndent: 0, text: '' };
  }
  const encoded = new TextEncoder().encode(res.stdout);
  const metrics = scanBufferMetrics(encoded, language);
  if (metrics.isBinary) {
    return { exists: true, codeLines: 0, maxIndent: 0, text: '' };
  }
  return {
    exists: true,
    codeLines: metrics.codeLines,
    maxIndent: metrics.maxIndent,
    text: res.stdout,
  };
}

export async function evaluateQualityDiff(
  env: QualityExecutionEnv,
  options?: DiffEvaluateOptions,
): Promise<QualityDiffResponse> {
  const stagedOnly = Boolean(options?.stagedOnly);
  const strict = Boolean(options?.strict);

  const gitCheck = await env.shell
    .exec('git', ['rev-parse', '--is-inside-work-tree'], { cwd: env.cwd, timeout: 5_000 })
    .catch(() => null);
  if (!gitCheck?.ok || gitCheck.stdout.trim() !== 'true') {
    throw createInvalidInputError(
      '`kb quality diff` requires a Git repository.',
      'Initialize Git or use `kb quality overview show` for non-Git directory analysis.',
    );
  }

  const { policy } = await loadQualityPolicy(env);
  const { baseRef, mergeBaseSha } = await resolveDiffBase(env, options?.baseRef, stagedOnly);
  const compareTarget = mergeBaseSha ?? baseRef;

  const diffArgs = stagedOnly
    ? ['diff', '--cached', '--name-status', '-M', compareTarget]
    : ['diff', '--name-status', '-M', compareTarget];
  const hunkArgs = stagedOnly
    ? ['diff', '--cached', '-U0', '-M', compareTarget]
    : ['diff', '-U0', '-M', compareTarget];

  const [nameStatusRes, hunkRes, workspaceScan] = await Promise.all([
    env.shell.exec('git', diffArgs, {
      cwd: env.cwd,
      maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
      timeout: 15_000,
    }),
    env.shell.exec('git', hunkArgs, {
      cwd: env.cwd,
      maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
      timeout: 15_000,
    }),
    scanWorkspaceFiles(env, policy),
  ]);

  const changedMap = new Map<string, ChangedFileRecord>();
  for (const rec of parseNameStatusOutput(nameStatusRes.ok ? nameStatusRes.stdout : '')) {
    if (!isHardSkippedPath(rec.newPath)) {
      changedMap.set(rec.newPath, rec);
    }
  }

  // Union untracked non-ignored files in working-tree mode
  if (!stagedOnly) {
    const untrackedRes = await env.shell.exec('git', ['ls-files', '-z', '--others', '--exclude-standard'], {
      cwd: env.cwd,
      maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
      timeout: 10_000,
    });
    if (untrackedRes.ok && untrackedRes.stdout) {
      for (const raw of untrackedRes.stdout.split('\0')) {
        const rel = toPosixPath(raw);
        if (rel && !isHardSkippedPath(rel) && !changedMap.has(rel)) {
          changedMap.set(rel, {
            status: 'A',
            oldPath: rel,
            newPath: rel,
            isUntracked: true,
          });
        }
      }
    }
  }

  const addedLinesByFile = parseUnifiedZeroAddedLines(hunkRes.ok ? hunkRes.stdout : '');
  const scannedByPath = new Map<string, ScannedWorkspaceFile>();
  for (const f of workspaceScan.files) {
    scannedByPath.set(f.path, f);
  }

  const nonRootPackages = workspaceScan.packages.filter((p) => p.dir !== '');
  const rootPackage = workspaceScan.packages.find((p) => p.dir === '');
  const findPackage = (relPath: string): string | undefined => {
    for (const pkg of nonRootPackages) {
      if (relPath === pkg.dir || relPath.startsWith(`${pkg.dir}/`)) {
        return pkg.name;
      }
    }
    return rootPackage?.name;
  };

  const affectedPackagesSet = new Set<string>();
  const breaches: QualityDiffDiagnostic[] = [];
  const warnings: QualityDiffDiagnostic[] = [];
  const burnedDown: Array<{ standardId: string; path: string; delta: number }> = [];
  let changedFilesChecked = 0;

  // Build effective file list for architecture boundary check (overlaying staged blobs when `--staged`)
  const archOverlayFiles = new Map<string, ScannedWorkspaceFile>(scannedByPath);

  const sortedChanges = [...changedMap.values()].sort((a, b) => a.newPath.localeCompare(b.newPath));

  for (const change of sortedChanges) {
    const pkgName = findPackage(change.newPath);
    if (pkgName) {
      affectedPackagesSet.add(pkgName);
    }

    const language = detectLanguage(change.newPath);
    const role = classifyFileRole(change.newPath, language, policy.classification);

    if (change.status === 'D') {
      archOverlayFiles.delete(change.newPath);
      if ((role === 'prod' || role === 'test') && compareTarget !== GIT_EMPTY_TREE_SHA) {
        const baseMetrics = await readGitBlobMetrics(env, `${compareTarget}:${change.oldPath}`, language);
        const budget = role === 'prod' ? policy.budgets.prodFileLines : policy.budgets.testFileLines;
        const stdId = role === 'prod' ? 'budgets:prod-file-error' : 'budgets:test-file-error';
        if (baseMetrics.exists && baseMetrics.codeLines >= budget.error) {
          burnedDown.push({ standardId: stdId, path: change.oldPath, delta: -1 });
        }
      }
      continue;
    }

    if (role === 'ignored') {
      continue;
    }

    let currentCodeLines = 0;
    let currentMaxIndent = 0;
    let currentText = '';

    if (stagedOnly) {
      const stagedBlob = await readGitBlobMetrics(env, `:${change.newPath}`, language);
      if (!stagedBlob.exists) {
        continue;
      }
      currentCodeLines = stagedBlob.codeLines;
      currentMaxIndent = stagedBlob.maxIndent;
      currentText = stagedBlob.text;

      const zone = matchZoneForPath(change.newPath, policy.zones);
      archOverlayFiles.set(change.newPath, {
        path: change.newPath,
        language,
        role,
        zoneId: zone.id,
        zoneLabel: zone.label,
        ...(pkgName ? { packageName: pkgName } : {}),
        size: currentText.length,
        mtime: Date.now(),
        codeLines: currentCodeLines,
        commentLines: 0,
        blankLines: 0,
        maxIndent: currentMaxIndent,
        p95Indent: 0,
        deepLinesCount: 0,
        imports: extractPolyglotImports(currentText, language),
      });
    } else {
      const scanned = scannedByPath.get(change.newPath);
      if (!scanned) {
        continue;
      }
      currentCodeLines = scanned.codeLines;
      currentMaxIndent = scanned.maxIndent;
      try {
        currentText = await env.fs.readFile(change.newPath, 'utf-8');
      } catch {
        currentText = '';
      }
    }

    changedFilesChecked += 1;

    // 1. Diff Guards on newly added lines
    if (policy.agentGuardrails.enforceDiffGuards) {
      let addedLines = addedLinesByFile.get(change.newPath);
      if (!addedLines && (change.isUntracked || compareTarget === GIT_EMPTY_TREE_SHA) && currentText) {
        const split = currentText.split('\n');
        if (split.length > 0 && split[split.length - 1] === '') {
          split.pop();
        }
        addedLines = split.map((content, idx) => ({ line: idx + 1, content }));
      }
      if (addedLines && addedLines.length > 0) {
        breaches.push(...evaluateDiffGuardsOnAddedLines(change.newPath, addedLines, policy.diffGuards));
      }
    }

    // 2. Modularity line budgets & oversized growth guardrails (prod & test code files)
    if (role === 'prod' || role === 'test') {
      const budget = role === 'prod' ? policy.budgets.prodFileLines : policy.budgets.testFileLines;
      const standardId = role === 'prod' ? 'budgets:prod-file-error' : 'budgets:test-file-error';
      const ratchet = policy.ratchets[standardId];
      const allowedUnderRatchet =
        !strict &&
        policy.agentGuardrails.enforceRatchets &&
        Boolean(
          ratchet &&
            ((ratchet.entries[change.newPath] ?? 0) > 0 || (ratchet.entries[change.oldPath] ?? 0) > 0),
        );

      const baseMetrics =
        change.status === 'A' || change.isUntracked || compareTarget === GIT_EMPTY_TREE_SHA
          ? { exists: false, codeLines: 0, maxIndent: 0, text: '' }
          : await readGitBlobMetrics(env, `${compareTarget}:${change.oldPath}`, language);

      if (currentCodeLines >= budget.error) {
        const wasAlreadyOversized = baseMetrics.exists && baseMetrics.codeLines >= budget.error;
        if (!wasAlreadyOversized && !allowedUnderRatchet) {
          breaches.push({
            code: 'QUALITY_BUDGET_EXCEEDED',
            severity: 'error',
            path: change.newPath,
            message: `${change.newPath} exceeds ${role} error budget (${currentCodeLines} code lines >= ${budget.error}).`,
            hint: `Split responsibilities into focused modules under ${budget.warn} code lines before merging.`,
          });
        } else if (strict) {
          breaches.push({
            code: 'QUALITY_BUDGET_EXCEEDED',
            severity: 'error',
            path: change.newPath,
            message: `${change.newPath} exceeds ${role} error budget in --strict mode (${currentCodeLines} >= ${budget.error}).`,
            hint: `Decompose ${change.newPath} below ${budget.error} code lines.`,
          });
        } else if (policy.agentGuardrails.blockOversizedGrowth && wasAlreadyOversized) {
          const growth = currentCodeLines - baseMetrics.codeLines;
          if (growth > policy.agentGuardrails.maxOversizedGrowthLines) {
            breaches.push({
              code: 'QUALITY_OVERSIZED_GROWTH',
              severity: 'error',
              path: change.newPath,
              message: `Oversized ${role} file ${change.newPath} grew by +${growth} code lines (${baseMetrics.codeLines} -> ${currentCodeLines}, max allowed +${policy.agentGuardrails.maxOversizedGrowthLines}).`,
              hint: `Extract newly added logic into a dedicated module instead of expanding an oversized file.`,
            });
          }
        }
      } else {
        if (baseMetrics.exists && baseMetrics.codeLines >= budget.error) {
          burnedDown.push({ standardId, path: change.newPath, delta: -1 });
        }
        if (currentCodeLines >= budget.warn) {
          warnings.push({
            code: 'QUALITY_BUDGET_WARN',
            severity: 'warning',
            path: change.newPath,
            message: `${change.newPath} is above ${role} warning budget (${currentCodeLines} / ${budget.warn} code lines, error at ${budget.error}).`,
            hint: `Consider decomposing before reaching the ${budget.error}-line hard ceiling.`,
          });
        }
      }

      if (currentMaxIndent > policy.budgets.maxNestingWarn && currentMaxIndent > baseMetrics.maxIndent) {
        warnings.push({
          code: 'QUALITY_DEEP_NESTING',
          severity: 'warning',
          path: change.newPath,
          message: `${change.newPath} increased max indentation nesting to ${currentMaxIndent} (warn threshold ${policy.budgets.maxNestingWarn}).`,
          hint: 'Use early returns or helper functions to flatten deeply nested control flow.',
        });
      }
    }
  }

  // 3. Architectural zone boundaries on changed/added files
  const changedSet = new Set(
    sortedChanges.filter((c) => c.status !== 'D').map((c) => c.newPath),
  );
  if (changedSet.size > 0 && policy.zones.length > 0) {
    const archEval = evaluateBuiltinArchitecture(
      [...archOverlayFiles.values()].map((f) => ({
        path: f.path,
        language: f.language,
        role: f.role,
        zoneId: f.zoneId,
        zoneLabel: f.zoneLabel,
        packageName: f.packageName,
        prodLines: f.role === 'prod' ? f.codeLines : 0,
        testLines: f.role === 'test' ? f.codeLines : 0,
        imports: f.imports,
      })),
      policy,
      workspaceScan.packages,
    );

    for (const violation of archEval.breaches) {
      if (!changedSet.has(violation.file)) {
        continue;
      }
      if (violation.status === 'under-ceiling' && !strict && policy.agentGuardrails.enforceRatchets) {
        continue;
      }
      const codeMap: Record<typeof violation.kind, string> = {
        'zone-boundary': 'QUALITY_ZONE_BOUNDARY_BREACH',
        'sibling-isolation': 'QUALITY_SIBLING_ISOLATION_BREACH',
        'runtime-boundary': 'QUALITY_RUNTIME_BOUNDARY_BREACH',
        'circular-dependency': 'QUALITY_CIRCULAR_DEPENDENCY_BREACH',
      };
      breaches.push({
        code: codeMap[violation.kind],
        severity: 'error',
        path: violation.file,
        ...(violation.line !== undefined ? { line: violation.line } : {}),
        message: violation.message,
        hint: violation.hint,
      });
    }
  }

  // 4. Targeted fast kb-devkit package checks when devkit.yaml is present (working-tree mode)
  const affectedPackages = [...affectedPackagesSet].sort();
  if (!stagedOnly && affectedPackages.length > 0) {
    const devkitTargeted = await runTargetedDevkitPackageCheck(env, affectedPackages);
    for (const finding of devkitTargeted.findings) {
      const findingPath = finding.file ?? finding.pkg;
      if (finding.file && !changedSet.has(finding.file)) {
        continue;
      }
      const stdId = `devkit:${finding.check}`;
      const ratchet = policy.ratchets[stdId];
      const under =
        !strict &&
        policy.agentGuardrails.enforceRatchets &&
        Boolean(ratchet && ((ratchet.entries[findingPath] ?? 0) > 0 || (ratchet.entries[finding.pkg] ?? 0) > 0));
      if (under) {
        continue;
      }
      breaches.push({
        code: `QUALITY_DEVKIT_${finding.check.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`,
        severity: 'error',
        path: findingPath,
        ...(finding.line !== undefined ? { line: finding.line } : {}),
        message: finding.message,
        hint: finding.fix ?? `Run \`kb-devkit check --package ${finding.pkg} --fast\` to verify package rules.`,
      });
    }
  }

  return {
    passed: breaches.length === 0,
    baseRef,
    ...(mergeBaseSha ? { mergeBaseSha } : {}),
    stagedOnly,
    changedFilesChecked,
    affectedPackages,
    breaches,
    warnings,
    burnedDown,
  };
}
