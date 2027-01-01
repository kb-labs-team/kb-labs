import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { isSensitiveWritePath } from '../../tools/utils.js';

export interface DirectCommandSegment {
  readonly executable: string;
  readonly args: string[];
}

export interface ParsedSafeCommand {
  readonly tier: 'read_only' | 'dev_script';
  readonly segments: DirectCommandSegment[];
  readonly normalizedCommand: string;
  readonly canonicalCwd: string;
}

export interface SafeCommandInput {
  readonly command: unknown;
  readonly cwd?: unknown;
  readonly workingDir?: string;
}

const MAX_COMMAND_LENGTH = 500;
const GIT_SAFE_PREFIX = [
  '--no-pager',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'diff.external=',
] as const;

const BUILD_MANIFEST_BASENAMES = new Set([
  'package.json',
  'pnpm-workspace.yaml',
  'makefile',
  'gnumakefile',
  'go.mod',
  'cargo.toml',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  '.npmrc',
]);

const DEV_SCRIPT_NAMES = new Set(['test', 'build', 'lint', 'typecheck', 'check', 'verify']);

/**
 * Matches workspace-relative paths that define build, test, or package-manager
 * scripts so agent edits automatically invalidate session dev-command trust.
 */
export function isBuildManifestPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').trim().toLowerCase();
  if (!normalized) { return false; }
  const base = basename(normalized);
  if (BUILD_MANIFEST_BASENAMES.has(base)) { return true; }
  if (base.startsWith('.yarnrc')) { return true; }
  if (/^(?:vitest|jest)\.config\.(?:js|cjs|mjs|ts|cts|mts)$/.test(base)) { return true; }
  if (/^tsconfig(?:\.[a-z0-9_-]+)*\.json$/.test(base)) { return true; }
  return false;
}

const MANIFEST_MUTATING_TOOLS = new Set([
  'fs_write',
  'fs_patch',
  'fs_replace',
  'fs_multi_edit',
  'fs_delete',
  'mass_replace',
]);

/**
 * Shared manifest-touch detection used by both Native and Codex interactive runners
 * to invalidate session dev/test command trust when build/test manifests change.
 */
export function toolCallTouchesBuildManifest(
  toolName: string,
  input: Record<string, unknown> | undefined,
  result?: { success?: boolean; metadata?: Record<string, unknown> },
): boolean {
  if (!MANIFEST_MUTATING_TOOLS.has(toolName)) { return false; }
  if (Boolean(input?.dryRun) || Boolean(result?.metadata?.dryRun)) { return false; }

  const meta = result?.metadata;
  if (meta) {
    if (Array.isArray(meta.writtenPaths)) {
      for (const p of meta.writtenPaths) {
        if (typeof p === 'string' && isBuildManifestPath(p)) { return true; }
      }
    }
    if (Array.isArray(meta.changeSnapshots)) {
      for (const entry of meta.changeSnapshots) {
        if (entry && typeof entry === 'object' && typeof (entry as { filePath?: unknown }).filePath === 'string') {
          if (isBuildManifestPath((entry as { filePath: string }).filePath)) { return true; }
        }
      }
    }
    const single = meta.changeSnapshot;
    if (single && typeof single === 'object' && typeof (single as { filePath?: unknown }).filePath === 'string') {
      if (isBuildManifestPath((single as { filePath: string }).filePath)) { return true; }
    }
  }

  if (result?.success === false) { return false; }
  if (!input) { return false; }

  for (const key of ['path', 'filePath', 'targetPath', 'scope', 'files'] as const) {
    const val = input[key];
    if (typeof val === 'string' && isBuildManifestPath(val)) { return true; }
  }
  for (const key of ['edits', 'files', 'additionalFiles'] as const) {
    const list = input[key];
    if (!Array.isArray(list)) { continue; }
    for (const entry of list) {
      if (entry && typeof entry === 'object' && typeof (entry as { path?: unknown }).path === 'string') {
        if (isBuildManifestPath((entry as { path: string }).path)) { return true; }
      }
    }
  }
  return false;
}

function hasForbiddenShellSyntax(raw: string): boolean {
  if (raw.length === 0 || raw.length > MAX_COMMAND_LENGTH) { return true; }
  if (/[^ -~]/.test(raw)) { return true; } // rejects newlines, tabs, control/non-ASCII chars
  if (/[|><;`$(){}]/.test(raw)) { return true; }
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw.trim())) { return true; }
  return false;
}

function tokenizeSimpleArgv(segment: string): string[] | null {
  const tokens: string[] = [];
  let i = 0;
  while (i < segment.length) {
    while (i < segment.length && segment[i] === ' ') { i += 1; }
    if (i >= segment.length) { break; }
    let token = '';
    let quoted: '"' | "'" | null = null;
    while (i < segment.length) {
      const ch = segment[i]!;
      if (quoted) {
        if (ch === quoted) {
          quoted = null;
          i += 1;
        } else if (ch === '\\' && quoted === '"') {
          return null;
        } else {
          token += ch;
          i += 1;
        }
      } else if (ch === '"' || ch === "'") {
        quoted = ch;
        i += 1;
      } else if (ch === ' ') {
        break;
      } else if (ch === '\\') {
        return null;
      } else {
        token += ch;
        i += 1;
      }
    }
    if (quoted) { return null; }
    tokens.push(token);
  }
  return tokens.length > 0 ? tokens : null;
}

function resolveCanonicalCwd(workingDir: string | undefined, rawCwd: unknown): { root: string; cwd: string; relCwd: string } | null {
  const cwdText = typeof rawCwd === 'string' ? rawCwd.trim() : '';
  if (!workingDir) {
    return cwdText ? null : { root: '', cwd: '', relCwd: '.' };
  }
  if (!isAbsolute(cwdText) && (cwdText.split(sep).includes('..') || cwdText.split('/').includes('..'))) {
    return null;
  }
  try {
    const root = realpathSync(workingDir);
    const cwd = realpathSync(resolve(workingDir, cwdText || '.'));
    const rel = relative(root, cwd);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) { return null; }
    if (!statSync(cwd).isDirectory()) { return null; }
    return { root, cwd, relCwd: rel ? rel.split(sep).join('/') : '.' };
  } catch {
    return null;
  }
}

/**
 * Resolves a path operand via realpathSync so symlinked ancestor directories
 * and aliases cannot escape the workspace root or bypass sensitive-path guards.
 */
function resolveSafeWorkspacePath(
  root: string,
  cwd: string,
  operand: string,
  options: { requireFile?: boolean; allowDot?: boolean } = {},
): string | null {
  if (!operand || operand.includes('\0') || isAbsolute(operand)) { return null; }
  if (operand === '.') {
    if (options.requireFile) { return null; }
    if (options.allowDot === false) { return null; }
  }
  if (operand.split('/').includes('..') || operand.split(sep).includes('..')) { return null; }
  if (isSensitiveWritePath(operand)) { return null; }
  if (!root || !cwd) {
    // Without workingDir (pure unit calls), still allow safe relative paths like package.json
    return options.requireFile ? null : operand;
  }
  try {
    const unresolved = resolve(cwd, operand);
    const lst = lstatSync(unresolved);
    if (lst.isSymbolicLink()) { return null; }
    const target = realpathSync(unresolved);
    const rel = relative(root, target);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) { return null; }
    const posixRel = rel.split(sep).join('/');
    if (isSensitiveWritePath(posixRel)) { return null; }
    if (options.requireFile && !statSync(target).isFile()) { return null; }
    return operand;
  } catch {
    return null;
  }
}

function isSensitiveGitRef(ref: string): boolean {
  if (!/^[A-Za-z0-9._/~^-]{1,128}$/.test(ref)) { return true; }
  return ref.includes('..') && ref.includes(':');
}

function isSafeGlobPattern(glob: string): boolean {
  if (!glob || glob.length > 100 || glob.includes('..') || isAbsolute(glob)) { return false; }
  const lower = glob.toLowerCase();
  if (lower.includes('.git') || lower.includes('.kb') || lower.includes('.env')) { return false; }
  return /^[A-Za-z0-9.*?_/\-[\],!]+$/.test(glob);
}

function parseReadOnlySegment(segment: string, root: string, cwd: string): DirectCommandSegment | null {
  const argv = tokenizeSimpleArgv(segment);
  if (!argv) { return null; }
  const [cmd, ...args] = argv;
  if (!cmd) { return null; }

  if (cmd === 'pwd') {
    return args.length === 0 ? { executable: 'pwd', args: [] } : null;
  }

  if (cmd === 'node' || cmd === 'pnpm' || cmd === 'npm') {
    return args.length === 1 && args[0] === '--version'
      ? { executable: cmd, args: ['--version'] }
      : null;
  }

  if (cmd === 'echo') {
    return /^echo +[a-zA-Z0-9._ -]+$/.test(segment.trim())
      ? { executable: 'echo', args }
      : null;
  }

  if (cmd === 'ls') {
    const out: string[] = [];
    let afterDoubleDash = false;
    for (const arg of args) {
      if (!afterDoubleDash && arg === '--') { afterDoubleDash = true; out.push(arg); continue; }
      if (!afterDoubleDash && arg.startsWith('-')) {
        if (!/^-[laht1]+$/.test(arg)) { return null; }
        out.push(arg);
      } else {
        const safe = resolveSafeWorkspacePath(root, cwd, arg);
        if (!safe) { return null; }
        out.push(safe);
      }
    }
    return { executable: 'ls', args: out };
  }

  if (cmd === 'cat' || cmd === 'head' || cmd === 'tail' || cmd === 'wc') {
    const out: string[] = [];
    let fileCount = 0;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg.startsWith('-')) {
        if (cmd === 'cat') { return null; }
        if (cmd === 'wc' && /^-[lwm]+$/.test(arg)) { out.push(arg); continue; }
        if ((cmd === 'head' || cmd === 'tail') && (arg === '-n' || arg === '-c')) {
          const next = args[i + 1];
          if (!next || !/^[1-9]\d{0,5}$/.test(next)) { return null; }
          out.push(arg, next);
          i += 1;
          continue;
        }
        if ((cmd === 'head' || cmd === 'tail') && /^-(?:n|c)[1-9]\d{0,5}$/.test(arg)) {
          out.push(arg);
          continue;
        }
        return null;
      }
      const safe = resolveSafeWorkspacePath(root, cwd, arg, { requireFile: true });
      if (!safe) { return null; }
      out.push(safe);
      fileCount += 1;
    }
    return fileCount > 0 ? { executable: cmd, args: out } : null;
  }

  if (cmd === 'rg') {
    const out: string[] = [];
    let afterDoubleDash = false;
    let filesMode = false;
    let patternSeen = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (!afterDoubleDash && arg === '--') { afterDoubleDash = true; out.push(arg); continue; }
      if (!afterDoubleDash && arg.startsWith('-')) {
        if (arg === '--files') { filesMode = true; out.push(arg); continue; }
        if (/^-[nilcFwS]+$/.test(arg)) { out.push(arg); continue; }
        if (arg === '-g' || arg === '--glob' || arg === '-t' || arg === '--type') {
          const next = args[i + 1];
          if (!next) { return null; }
          if ((arg === '-g' || arg === '--glob') && !isSafeGlobPattern(next)) { return null; }
          if ((arg === '-t' || arg === '--type') && !/^[a-z0-9_+-]{1,32}$/i.test(next)) { return null; }
          out.push(arg, next);
          i += 1;
          continue;
        }
        if (arg === '-m' || arg === '-C' || arg === '-A' || arg === '-B') {
          const next = args[i + 1];
          if (!next || !/^\d{1,3}$/.test(next)) { return null; }
          out.push(arg, next);
          i += 1;
          continue;
        }
        return null; // Rejects --pre, --pre-glob, -z, --search-zip, --hidden, --no-ignore*
      }
      if (!filesMode && !patternSeen) {
        if (!arg || arg.length > 200) { return null; }
        patternSeen = true;
        out.push(arg);
      } else {
        const safe = resolveSafeWorkspacePath(root, cwd, arg);
        if (!safe) { return null; }
        out.push(safe);
      }
    }
    return (filesMode || patternSeen) ? { executable: 'rg', args: out } : null;
  }

  if (cmd === 'git') {
    if (args.length === 1 && args[0] === '--version') {
      return { executable: 'git', args: [...GIT_SAFE_PREFIX, '--version'] };
    }
    const sub = args[0];
    const rest = args.slice(1);
    if (sub === 'status') {
      if (!rest.every(a => /^(?:--short|--branch|--porcelain|-s|-sb|-b)$/.test(a))) { return null; }
      return { executable: 'git', args: [...GIT_SAFE_PREFIX, 'status', ...rest] };
    }
    if (sub === 'branch') {
      return rest.length === 1 && rest[0] === '--show-current'
        ? { executable: 'git', args: [...GIT_SAFE_PREFIX, 'branch', '--show-current'] }
        : null;
    }
    if (sub === 'rev-parse') {
      const allowed = new Set(['--abbrev-ref', '--short', '--show-toplevel', 'HEAD']);
      if (rest.length === 0 || !rest.every(a => allowed.has(a))) { return null; }
      return { executable: 'git', args: [...GIT_SAFE_PREFIX, 'rev-parse', ...rest] };
    }
    if (sub === 'diff') {
      const out: string[] = [...GIT_SAFE_PREFIX, 'diff', '--no-ext-diff', '--no-textconv'];
      let afterDoubleDash = false;
      for (const a of rest) {
        if (!afterDoubleDash && a === '--') { afterDoubleDash = true; out.push(a); continue; }
        if (!afterDoubleDash && a.startsWith('-')) {
          if (!/^(?:--stat|--name-only|--name-status|--cached|--staged|--unified=\d{1,3}|-U\d{1,3})$/.test(a)) {
            return null;
          }
          out.push(a);
        } else if (afterDoubleDash) {
          const safe = resolveSafeWorkspacePath(root, cwd, a);
          if (!safe) { return null; }
          out.push(safe);
        } else if (isSensitiveGitRef(a)) {
          return null;
        } else {
          out.push(a);
        }
      }
      return { executable: 'git', args: out };
    }
    if (sub === 'log') {
      const out: string[] = [...GIT_SAFE_PREFIX, 'log', '--no-ext-diff', '--no-textconv'];
      let afterDoubleDash = false;
      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i]!;
        if (!afterDoubleDash && a === '--') { afterDoubleDash = true; out.push(a); continue; }
        if (!afterDoubleDash && a.startsWith('-')) {
          if (a === '-n') {
            const next = rest[i + 1];
            if (!next || !/^(?:[1-9]|[1-4]\d|50)$/.test(next)) { return null; }
            out.push('-n', next);
            i += 1;
          } else if (/^(?:--max-count=(?:[1-9]|[1-4]\d|50)|--oneline|--stat|--name-only|--no-merges|--format=(?:oneline|short|medium))$/.test(a)) {
            out.push(a);
          } else {
            return null;
          }
        } else {
          const safe = resolveSafeWorkspacePath(root, cwd, a);
          if (!safe) { return null; }
          out.push(safe);
        }
      }
      return { executable: 'git', args: out };
    }
    if (sub === 'show') {
      const out: string[] = [...GIT_SAFE_PREFIX, 'show', '--no-ext-diff', '--no-textconv'];
      for (const a of rest) {
        if (a.startsWith('-')) {
          if (!/^(?:--stat|--name-only|--no-patch|-s)$/.test(a)) { return null; }
          out.push(a);
        } else if (isSensitiveGitRef(a)) {
          return null;
        } else {
          out.push(a);
        }
      }
      return { executable: 'git', args: out };
    }
    return null;
  }

  return null;
}

/**
 * Tier 0: strict bounded read-only inspection commands safe for direct-argv
 * execution (`shell: false`) with zero LLM classification cost.
 */
export function parseSafeReadOnlyCommand(
  input: SafeCommandInput,
  options: { allowEcho?: boolean } = {},
): ParsedSafeCommand | null {
  if (typeof input.command !== 'string') { return null; }
  const trimmed = input.command.trim();
  if (hasForbiddenShellSyntax(trimmed)) { return null; }
  // Reject lone `&` (background) and allow only clean `&&` separators
  if (/(?<!&)&(?!&)|&&&/.test(trimmed)) { return null; }

  const resolved = resolveCanonicalCwd(input.workingDir, input.cwd);
  if (!resolved) { return null; }

  const rawSegments = trimmed.split('&&').map(s => s.trim());
  if (rawSegments.some(s => s.length === 0)) { return null; }

  const segments: DirectCommandSegment[] = [];
  for (const raw of rawSegments) {
    const seg = parseReadOnlySegment(raw, resolved.root, resolved.cwd);
    if (!seg) { return null; }
    if (seg.executable === 'echo' && options.allowEcho === false) { return null; }
    segments.push(seg);
  }

  return {
    tier: 'read_only',
    segments,
    normalizedCommand: rawSegments.join(' && '),
    canonicalCwd: resolved.relCwd,
  };
}

function isSafePackageFilter(pkg: string): boolean {
  return /^[@a-z0-9][a-z0-9._/-]{0,120}$/i.test(pkg) && !pkg.includes('..');
}

function isSafeVitestOrToolArg(arg: string, root: string, cwd: string): boolean {
  if (arg === 'run' || arg === '--run' || arg === '--passWithNoTests' || arg === '--noEmit' || arg === '--quiet' || arg === '--fix') {
    return true;
  }
  if (/^--(?:maxWorkers=\d{1,2}|reporter=(?:verbose|default|dot|json)|testNamePattern=[A-Za-z0-9 ._-]{1,80}|project=[A-Za-z0-9._/-]{1,80})$/.test(arg)) {
    return true;
  }
  if (arg.startsWith('-')) { return false; }
  return Boolean(resolveSafeWorkspacePath(root, cwd, arg));
}

/**
 * Tier 1: strict single bounded dev/test/build/lint/typecheck command.
 * Executes via direct argv (`shell: false`) without `&&` chaining.
 */
export function parseSafeDevCommand(input: SafeCommandInput): ParsedSafeCommand | null {
  if (typeof input.command !== 'string') { return null; }
  const trimmed = input.command.trim();
  if (hasForbiddenShellSyntax(trimmed) || trimmed.includes('&')) { return null; }

  const resolved = resolveCanonicalCwd(input.workingDir, input.cwd);
  if (!resolved) { return null; }

  const argv = tokenizeSimpleArgv(trimmed);
  if (!argv) { return null; }
  const [cmd, ...args] = argv;
  if (!cmd) { return null; }

  let segment: DirectCommandSegment | null = null;

  if (cmd === 'pnpm') {
    if (args.length >= 1 && DEV_SCRIPT_NAMES.has(args[0]!) && args.slice(1).every(a => a === '--' || isSafeVitestOrToolArg(a, resolved.root, resolved.cwd))) {
      segment = { executable: 'pnpm', args };
    } else if (args.length >= 2 && args[0] === 'run' && DEV_SCRIPT_NAMES.has(args[1]!) && args.slice(2).every(a => a === '--' || isSafeVitestOrToolArg(a, resolved.root, resolved.cwd))) {
      segment = { executable: 'pnpm', args };
    } else if (
      args.length >= 3
      && args[0] === '--filter'
      && isSafePackageFilter(args[1]!)
      && DEV_SCRIPT_NAMES.has(args[2]!)
      && args.slice(3).every(a => a === '--' || isSafeVitestOrToolArg(a, resolved.root, resolved.cwd))
    ) {
      segment = { executable: 'pnpm', args };
    } else if (
      args.length >= 2
      && args[0] === 'exec'
      && (args[1] === 'vitest' || args[1] === 'tsc' || args[1] === 'eslint')
      && args.slice(2).every(a => isSafeVitestOrToolArg(a, resolved.root, resolved.cwd))
    ) {
      segment = { executable: 'pnpm', args };
    }
  } else if (cmd === 'npm') {
    if (args.length >= 1 && args[0] === 'test' && args.slice(1).every(a => a === '--' || isSafeVitestOrToolArg(a, resolved.root, resolved.cwd))) {
      segment = { executable: 'npm', args };
    } else if (args.length >= 2 && args[0] === 'run' && DEV_SCRIPT_NAMES.has(args[1]!) && args.slice(2).every(a => a === '--' || isSafeVitestOrToolArg(a, resolved.root, resolved.cwd))) {
      segment = { executable: 'npm', args };
    }
  } else if (cmd === 'go') {
    const sub = args[0];
    if (sub === 'test' || sub === 'vet' || sub === 'build') {
      const rest = args.slice(1);
      let ok = true;
      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i]!;
        if (a === '-v' || a === '-race' || a === '-short' || a === '-failfast') { continue; }
        if (/^-(?:count=\d{1,3}|timeout=\d{1,3}[smh]|run=[A-Za-z0-9._^$|()-]{1,80})$/.test(a)) { continue; }
        if (a === '-run' || a === '-timeout' || a === '-count') {
          const next = rest[i + 1];
          if (!next || next.startsWith('-')) { ok = false; break; }
          if (a === '-count' && !/^\d{1,3}$/.test(next)) { ok = false; break; }
          if (a === '-timeout' && !/^\d{1,3}[smh]$/.test(next)) { ok = false; break; }
          if (a === '-run' && !/^[A-Za-z0-9._^$|()-]{1,80}$/.test(next)) { ok = false; break; }
          i += 1;
          continue;
        }
        if (a.startsWith('-')) { ok = false; break; } // rejects -exec, -toolexec, -o
        if (!/^\.\/[A-Za-z0-9._/-]*$/.test(a) || a.split('/').includes('..')) { ok = false; break; }
      }
      if (ok) { segment = { executable: 'go', args }; }
    }
  } else if (cmd === 'cargo') {
    const sub = args[0];
    if (sub === 'test' || sub === 'check' || sub === 'clippy') {
      const rest = args.slice(1);
      let ok = true;
      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i]!;
        if (/^(?:--lib|--bins|--tests|--workspace|--all-targets|--no-run|--quiet|-q)$/.test(a)) { continue; }
        if (a === '-p' || a === '--package') {
          const next = rest[i + 1];
          if (!next || !/^[A-Za-z0-9._-]{1,80}$/.test(next)) { ok = false; break; }
          i += 1;
          continue;
        }
        ok = false;
        break;
      }
      if (ok) { segment = { executable: 'cargo', args }; }
    }
  } else if (cmd === 'pytest') {
    let ok = true;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (/^(?:-q|-v|-x|--quiet|--verbose|--maxfail=\d{1,3})$/.test(a)) { continue; }
      if (a === '-k') {
        const next = args[i + 1];
        if (!next || !/^[A-Za-z0-9._ -]{1,80}$/.test(next)) { ok = false; break; }
        i += 1;
        continue;
      }
      if (a.startsWith('-')) { ok = false; break; } // rejects -o, -c, --basetemp
      if (!resolveSafeWorkspacePath(resolved.root, resolved.cwd, a)) { ok = false; break; }
    }
    if (ok) { segment = { executable: 'pytest', args }; }
  } else if (cmd === 'kb-devkit') {
    const isCheck = args[0] === 'check';
    const isRun = args[0] === 'run' && ['build', 'test', 'lint', 'typecheck'].includes(args[1] ?? '');
    if (isCheck || isRun) {
      const rest = args.slice(isCheck ? 1 : 2);
      let ok = true;
      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i]!;
        if (a === '--affected' || a === '--fast' || a === '--json') { continue; }
        if (a === '--only') {
          const next = rest[i + 1];
          if (!next || !/^[a-z0-9._-]{1,64}$/i.test(next)) { ok = false; break; }
          i += 1;
          continue;
        }
        ok = false;
        break;
      }
      if (ok) { segment = { executable: 'kb-devkit', args }; }
    }
  }

  if (!segment) { return null; }

  return {
    tier: 'dev_script',
    segments: [segment],
    normalizedCommand: trimmed,
    canonicalCwd: resolved.relCwd,
  };
}
