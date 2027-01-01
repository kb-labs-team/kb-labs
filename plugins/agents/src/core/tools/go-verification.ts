import { createGoVerificationGuidance } from './go-verification-guidance.js';
import type { VerificationProfile } from './verification-profile.js';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import type { ToolVerificationRole } from '../../contracts/tool-pack.js';
import { redactToolSecrets } from '../../contracts/tool-secrets.js';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const GO_BINARIES = ['/opt/homebrew/bin/go', '/usr/local/go/bin/go', '/usr/local/bin/go', '/opt/local/bin/go'];
const COMMAND_LINE_TOOLS = '/Library/Developer/CommandLineTools/usr';
const HOST_GIT = `${COMMAND_LINE_TOOLS}/bin/git`;
const GO_CHECK_TIMEOUT = 120_000;
const MAX_OUTPUT = 4 * 1024 * 1024;
const OUTPUT_TAIL = 12 * 1024;
const RELATIVE_PATH = /^(?:[\w][\w.-]*\/)*[\w][\w.-]*$/;
const PRIVATE_PATHS = String.raw`(\.env(\.[^/]*)?|\.git|\.kb|\.ssh|\.codex|\.claude|\.aws|\.config|\.kube|\.netrc|\.npmrc|\.pypirc|node_modules|[^/]*\.(pem|p12|pfx|key))`;

type VerificationResult = {
  success: boolean;
  output: string;
  metadata?: {
    selectedTests?: number;
    addedTests?: number;
    modifiedTests?: number;
    passedTests: number;
    passedNames?: string[];
    originalPasses?: string[];
    originalFailures?: string[];
    comparisonIncomplete?: boolean;
    packagesWithoutChanges?: string[];
    failedNames?: string[];
    regressedTests?: string[];
    buildFailure?: { package: string; locations: string[] };
  };
};
type CommandResult = VerificationResult & {
  passedTests: number;
  samples?: ReadonlyMap<string, string>;
  outcomes?: ReadonlyMap<string, 'pass' | 'fail'>;
};
type TestHistory = Map<string, { last: 'pass' | 'fail'; failed: boolean }>;
type TestFingerprints = ReadonlyMap<string, string>;

export const goVerificationRole: ToolVerificationRole = {
  hasEvidence(result) {
    const passedTests = result.metadata?.passedTests;
    return typeof passedTests === 'number' && Number.isSafeInteger(passedTests) && passedTests > 0;
  },
};

export interface GoVerificationBaseline {
  readonly workspace: string;
  readonly spec: string;
  readonly tests: ReadonlyMap<string, TestFingerprints>;
}

function within(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function checkPaths(root: string, spec: string) {
  if (spec.length > 1024) { throw new Error('Go verification selection is too long.'); }
  const focused = spec.endsWith('#changed');
  const [directory, selection, ...extra] = (focused ? spec.slice(0, -'#changed'.length) : spec).split(':');
  const packages = selection?.split(',') ?? [];
  if (extra.length || (directory !== '.' && !RELATIVE_PATH.test(directory ?? '')) ||
      !packages.length || packages.length > 12 || packages.some(pkg => pkg !== '.' &&
        (!pkg.startsWith('./') || !RELATIVE_PATH.test(pkg.slice(2))))) {
    throw new Error('Use module:package[,package] with fixed relative directories, for example tools/kb-create:./v2/resolve.');
  }
  const workspace = await realpath(root);
  if (workspace === '/' || within(workspace, await realpath(homedir()))) {
    throw new Error('Select a workspace inside the home directory or a dedicated project directory.');
  }
  const moduleDir = await realpath(join(workspace, directory!));
  if (!within(workspace, moduleDir) || !(await lstat(join(moduleDir, 'go.mod'))).isFile()) {
    throw new Error('Go verification requires a module with a regular go.mod within the workspace.');
  }
  for (const pkg of packages) {
    const path = await realpath(join(moduleDir, pkg));
    if (!within(moduleDir, path) || !(await stat(path)).isDirectory()) {
      throw new Error('Go package directories must resolve within the selected module.');
    }
  }
  return { workspace, moduleDir, packages: [...new Set(packages)], focused };
}

function testFingerprints(source: string): TestFingerprints {
  // Mask comments and literals without moving the offsets used to hash each declaration.
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|`[^`]*`|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g,
    value => value.replace(/[^\n]/g, ' '));
  const tests = new Map<string, string>();
  for (const match of code.matchAll(/^[\t ]*func[\t ]+(Test[A-Z0-9_]\w*)[\t ]*\(/gm)) {
    const start = match.index;
    let cursor = start + match[0].length;
    let depth = 1;
    while (cursor < code.length && depth > 0) {
      if (code[cursor] === '(') { depth++; }
      if (code[cursor] === ')') { depth--; }
      cursor++;
    }
    const opening = /^\s*\{/.exec(code.slice(cursor));
    if (!opening) { continue; }
    cursor += opening[0].length;
    depth = 1;
    while (cursor < code.length && depth > 0) {
      if (code[cursor] === '{') { depth++; }
      if (code[cursor] === '}') { depth--; }
      cursor++;
    }
    if (depth === 0) { tests.set(match[1]!, createHash('sha256').update(source.slice(start, cursor)).digest('hex')); }
  }
  return tests;
}

async function packageTests(moduleDir: string, pkg: string): Promise<TestFingerprints> {
  const directory = join(moduleDir, pkg);
  const tests = new Map<string, string>();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('_test.go')) { continue; }
    const file = join(directory, entry.name);
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 2 * 1024 * 1024) {
      throw new Error('Focused Go verification requires regular, nonlinked test files up to 2 MiB.');
    }
    for (const [name, hash] of testFingerprints(await readFile(file, 'utf8'))) { tests.set(name, hash); }
  }
  return tests;
}

// Keep original bytes private to the verifier, never in serializable metadata.
type PackageSources = ReadonlyMap<string, Buffer>;
const originals = new WeakMap<GoVerificationBaseline, PackageSources>();

async function packageSources(moduleDir: string, packages: string[]): Promise<PackageSources> {
  const sources = new Map<string, Buffer>();
  let remaining = 8 * 1024 * 1024;
  for (const pkg of packages) {
    const dir = join(moduleDir, pkg);
    if (await realpath(dir) !== dir || new RegExp(`/${PRIVATE_PATHS}(/|$)`).test(dir)) {
      throw new Error('Unsupported source directory.');
    }
    for (const entry of await readdir(dir, {withFileTypes: true})) {
      if (!entry.name.endsWith('.go') || entry.name.endsWith('_test.go') || /^[._]/.test(entry.name)) {continue;}
      if (!entry.isFile() || sources.size >= 512) {throw new Error('Unsupported package source.');}
      const path = join(dir, entry.name);
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size > remaining) {throw new Error('Unsupported package source.');}
        const bytes = await handle.readFile();
        remaining -= bytes.length;
        if (remaining < 0 || info.size !== bytes.length) {throw new Error('Unstable package source.');}
        sources.set(path, bytes);
      } finally {await handle.close();}
    }
  }
  return sources;
}

async function originalOverlay(initial: PackageSources, current: PackageSources, scratch: string): Promise<string | undefined> {
  const replace: Record<string, string> = {};
  let i = 0;
  for (const [path, bytes] of initial) {
    if (current.get(path)?.equals(bytes)) {continue;}
    const source = join(scratch, `original-${i++}.go`);
    await writeFile(source, bytes, {mode: 0o400, flag: 'wx'});
    replace[path] = source;
  }
  for (const path of current.keys()) {
    if (!initial.has(path)) {replace[path] = '';}
  }
  if (!Object.keys(replace).length) {return undefined;}
  const overlay = join(scratch, 'original.json');
  await writeFile(overlay, JSON.stringify({Replace: replace}), {mode: 0o400, flag: 'wx'});
  return overlay;
}

export async function captureGoBaseline(root: string, spec: string): Promise<GoVerificationBaseline> {
  const { workspace, moduleDir, packages, focused } = await checkPaths(root, spec);
  const tests = focused ? new Map(await Promise.all(packages.map(async pkg => [pkg, await packageTests(moduleDir, pkg)] as const))) : new Map();
  const baseline = { workspace, spec, tests };
  if (focused && process.platform === 'darwin') {
    const initial = await packageSources(moduleDir, packages).catch(() => undefined);
    if (initial) {originals.set(baseline, initial);}
  }
  return baseline;
}

async function hostGo(): Promise<string> {
  for (const path of GO_BINARIES) {
    try {
      await access(path, constants.X_OK);
      return await realpath(path);
    } catch { /* Try the next system installation. */ }
  }
  throw new Error('A host Go installation was not found in the standard macOS locations.');
}

function directoryRules(paths: string[]): string {
  return paths.map(path => `(subpath ${JSON.stringify(path)})`).join(' ');
}

function verificationProfile(workspace: string, scratch: string, go: string, goRoot: string, moduleCache: string,
  phase: { compileCache: string } | { testBinary: string; hiddenCache: string }): string {
  if (/["\r\n]/.test(workspace)) { throw new Error('Workspace path cannot be represented in the macOS sandbox.'); }
  const escapedWorkspace = workspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const privateRegex = `^(/System/Volumes/Data)?${escapedWorkspace}(/[^/]*)*/${PRIVATE_PATHS}(/|$)`;
  const executablePaths = [goRoot, scratch, '/usr/bin', '/bin'];
  const writable = [scratch];
  if ('compileCache' in phase) { writable.push(phase.compileCache); }
  const testBinary = 'testBinary' in phase ? `(literal ${JSON.stringify(phase.testBinary)})` : '';
  const hiddenCache = 'hiddenCache' in phase ? `(deny file-read* ${directoryRules([phase.hiddenCache, `/System/Volumes/Data${phase.hiddenCache}`])})` : '';
  return `(version 1)
(deny default)
(allow process-fork process-info* sysctl-read)
(allow signal (target same-sandbox))
(deny network*)
(allow file-read-metadata)
(allow file-read* ${directoryRules([...executablePaths, ...writable, workspace, moduleCache, '/System/Library', '/usr/lib'])}
  ${testBinary}
  (literal ${JSON.stringify(go)}) (literal "${HOST_GIT}") (literal "/")
  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/urandom"))
(deny file-read* (regex #"${privateRegex}"))
${hiddenCache}
(allow file-write* ${directoryRules(writable)} (literal "/dev/null"))
(allow process-exec ${directoryRules(executablePaths)} ${testBinary} (literal ${JSON.stringify(go)}) (literal "${HOST_GIT}"))
`;
}

function runGo(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  expectedTests: string[] | undefined, signal: AbortSignal): Promise<CommandResult> {
  return new Promise(resolve => {
    const child = spawn(executable, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = Buffer.alloc(0);
    let bytes = 0;
    let partial = '';
    const decoder = new StringDecoder('utf8');
    const passed = new Set<string>();
    const outcomes = new Map<string, 'pass' | 'fail'>();
    const samples = new Map<string, string>();
    let stopped: string | undefined;
    const stop = (reason: string) => {
      if (stopped) { return; }
      stopped = reason;
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* The process group already exited. */ }
      }
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const cancel = () => stop('Go verification was cancelled.');
    const timer = setTimeout(() => stop('Go verification exceeded its time limit.'), GO_CHECK_TIMEOUT);
    const allowOutput = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT) { stop('Go verification exceeded its output limit.'); }
      return !stopped;
    };
    const save = (output: string | Buffer) => {
      const combined = Buffer.concat([tail, Buffer.from(output)]);
      tail = Buffer.from(combined.subarray(-OUTPUT_TAIL));
    };
    const event = (line: string) => {
      try {
        const row = JSON.parse(line) as { Action?: unknown; Test?: unknown; Output?: unknown };
        if ((row.Action === 'pass' || row.Action === 'fail') && typeof row.Test === 'string' &&
            expectedTests?.includes(row.Test)) { outcomes.set(row.Test, row.Action); }
        if (row.Action === 'pass' && typeof row.Test === 'string') { passed.add(row.Test); }
        if (typeof row.Output === 'string') {
          save(row.Output);
          // Keep the latest source-located line for a selected test. This
          // can be a log, so it must never establish the outcome or cause.
          if (row.Action === 'output' && typeof row.Test === 'string' && expectedTests?.includes(row.Test)) {
            const line = row.Output.trim();
            if (/^[\w.-]{1,180}\.go:\d{1,9}: /.test(line)) {
              samples.set(row.Test, redactToolSecrets(line.replace(/[\p{Cc}]/gu, ' ')).slice(0, 240));
            }
          }
        }
      } catch { save(`${line}\n`); }
    };
    child.stdout.on('data', (chunk: Buffer) => {
      if (!allowOutput(chunk)) { return; }
      const lines = (partial + decoder.write(chunk)).split('\n');
      partial = lines.pop() ?? '';
      for (const line of lines) { event(line); }
    });
    child.stderr.on('data', (chunk: Buffer) => { if (allowOutput(chunk)) { save(chunk); } });
    child.on('error', () => stop('The macOS Go sandbox could not start.'));
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      partial += decoder.end();
      if (partial) { event(partial); }
      const missing = expectedTests?.filter(name => !passed.has(name)) ?? [];
      const success = !stopped && code === 0 && !missing.length;
      const outcome = stopped ?? (code !== 0 ? `Go verification failed (${code ?? exitSignal ?? 'terminated'}).` :
        missing.length ? `Focused Go tests did not pass: ${missing.join(', ')}.` :
        expectedTests ? (passed.size ? 'Go verification passed.' : 'Go verification finished without a passing test.') : '');
      const log = redactToolSecrets(tail.toString().replace(/[\p{Cc}]/gu, char => '\n\t'.includes(char) ? char : ''));
      const metadata = expectedTests?.length ? {
        selectedTests: expectedTests.length,
        passedTests: expectedTests.length - missing.length,
        passedNames: expectedTests.filter(name => passed.has(name)).slice(0, 3),
      } : undefined;
      resolve({ success, metadata, samples, outcomes: stopped ? undefined : outcomes, passedTests: passed.size, output: [outcome, log.trim()].filter(Boolean).join('\n') });
    });
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) { cancel(); }
  });
}

async function verifyWithCache(root: string, spec: string, signal: AbortSignal, baseline: GoVerificationBaseline | undefined,
  history: TestHistory, getCache: () => Promise<string>): Promise<VerificationResult> {
  if (signal.aborted) { return { success: false, output: 'Go verification was cancelled.' }; }
  if (process.platform !== 'darwin') { return { success: false, output: 'Go verification requires the macOS sandbox.' }; }
  let ownedDirectory: string | undefined;
  try {
    await access(SANDBOX_EXEC, constants.X_OK);
    const { workspace, moduleDir, packages, focused } = await checkPaths(root, spec);
    const declarations = new Map<string, TestFingerprints>();
    const selections: Array<{ package: string; tests: string[] }> = [];
    const packagesWithoutChanges: string[] = [];
    let addedTests = 0;
    let modifiedTests = 0;
    if (focused) {
      if (baseline?.workspace !== workspace || baseline.spec !== spec) {
        throw new Error('Focused Go verification requires a baseline captured for this workspace and selection.');
      }
      for (const pkg of packages) {
        const before = baseline.tests.get(pkg);
        const current = await packageTests(moduleDir, pkg);
        declarations.set(pkg, current);
        const tests = [...current].filter(([name, hash]) => before?.get(name) !== hash).map(([name]) => name);
        for (const name of tests) {
          if (before?.has(name)) {modifiedTests++;} else {addedTests++;}
        }
        if (tests.length) { selections.push({ package: pkg, tests }); }
        else { packagesWithoutChanges.push(pkg); }
      }
      if (!selections.length) { throw new Error('No new or changed top-level Go tests were found in the selected packages.'); }
      if (selections.some(selection => selection.tests.length > 64)) { throw new Error('Focused Go verification can run up to 64 tests per package.'); }
    } else {
      selections.push(...packages.map(pkg => ({ package: pkg, tests: [] })));
    }
    const go = await hostGo();
    if (within(workspace, go)) { throw new Error('The system Go toolchain must be outside the workspace.'); }
    ownedDirectory = await mkdtemp('/private/tmp/kb-go-check-');
    const scratch = join(ownedDirectory, 'sandbox');
    const compileScratch = join(ownedDirectory, 'compile');
    if (within(workspace, ownedDirectory)) { throw new Error('Go verification requires temporary storage outside the workspace.'); }
    const compileCache = await getCache();
    await Promise.all([mkdir(scratch), mkdir(compileScratch)]);
    const runtimeCache = join(scratch, 'runtime-cache');
    const temp = join(scratch, 'tmp');
    const gitTemplate = join(scratch, 'git-template');
    await Promise.all([mkdir(runtimeCache), mkdir(temp), mkdir(gitTemplate)]);
    const env = {
      PATH: `${dirname(go)}:${COMMAND_LINE_TOOLS}/bin:/usr/bin:/bin`, HOME: scratch, TMPDIR: temp,
      GOENV: 'off', GOWORK: 'off', GOTOOLCHAIN: 'local',
      GOPROXY: 'off', GOSUMDB: 'off', GOFLAGS: '-mod=readonly', CGO_ENABLED: '0', GOCACHE: runtimeCache, GOMAXPROCS: '2',
      GIT_CONFIG_NOSYSTEM: '1', GIT_TEMPLATE_DIR: gitTemplate, GIT_TERMINAL_PROMPT: '0',
    };
    const { stdout } = await promisify(execFile)(go, ['env', 'GOROOT'], {
      cwd: scratch, env, encoding: 'utf8', timeout: 5_000, maxBuffer: 8_192, signal,
    });
    const goRoot = await realpath(stdout.trim());
    if (goRoot === '/' || within(workspace, goRoot) || within(goRoot, workspace)) {
      throw new Error('The system Go toolchain must be outside the workspace.');
    }
    const defaultCache = join(await realpath(homedir()), 'go', 'pkg', 'mod');
    let moduleCache = join(compileScratch, 'module-cache');
    await mkdir(moduleCache);
    const realCache = await realpath(defaultCache).catch(() => undefined);
    if (realCache && realCache === defaultCache && !within(realCache, workspace)) { moduleCache = realCache; }
    // Compilation runs the trusted toolchain only. Each test sandbox receives one immutable binary.
    const compileProfile = join(ownedDirectory, 'compile.sb');
    await writeFile(compileProfile, verificationProfile(workspace, compileScratch, go, goRoot, moduleCache, { compileCache }), { mode: 0o400 });
    const compileEnv = { ...env, HOME: compileScratch, TMPDIR: compileScratch, GOMODCACHE: moduleCache, GOCACHE: compileCache };
    const testEnv = { ...env, GOMODCACHE: moduleCache };
    const converter = join(compileCache, 'test2json');
    const results: CommandResult[] = [];
    const diagnostics: string[] = [];
    const addSamples = (result: CommandResult, pkg: string, scope: 'Current' | 'Original') => {
      for (const [name, outcome] of result.outcomes ?? []) {
        const sample = result.samples?.get(name);
        if (diagnostics.length >= 3) {break;}
        if (outcome === 'fail' && sample) {
          diagnostics.push(`${scope} test output (untrusted) ${pkg}/${name}: ${sample}`);
        }
      }
    };
    const transitions = new Map<string, string[]>();
    const regressedTests: string[] = [];
    let buildFailure: { package: string; locations: string[] } | undefined;
    const runSignal = AbortSignal.any([signal, AbortSignal.timeout(GO_CHECK_TIMEOUT)]);
    for (const [index, selection] of selections.entries()) {
      const binary = join(compileScratch, `${index}.test`);
      const compile = await runGo(SANDBOX_EXEC, ['-f', compileProfile, go, 'test', '-c', '-json', '-o', binary, selection.package],
        moduleDir, compileEnv, undefined, runSignal);
      if (!compile.success) {
        results.push(compile);
        // Only location tokens from the compiler, never arbitrary diagnostic text from tests.
        const locations = [...compile.output.matchAll(/^([\w./-]{1,180}\.go:\d+:\d+):/gm)]
          .map(match => match[1]!).filter(location => !location.startsWith('/') && !location.includes('..'));
        if (!runSignal.aborted && locations.length) {
          buildFailure = { package: selection.package, locations: [...new Set(locations)].slice(0, 3) };
        }
        break;
      }
      if (!await access(binary, constants.X_OK).then(() => true, () => false)) {
        results.push({ success: !selection.tests.length, passedTests: 0, output: `No Go test binary was produced for ${selection.package}.` });
        continue;
      }
      // Recent Go distributions build 'go tool test2json' on demand. A
      // fresh runtime cache would rebuild it per package and comparison.
      // Build only the host tool outside the module in the compiler sandbox.
      if (!await access(converter, constants.X_OK).then(() => true, () => false)) {
        const helper = await runGo(SANDBOX_EXEC, ['-f', compileProfile, go, 'build', '-o', converter, 'cmd/test2json'],
          compileScratch, { ...compileEnv, GO111MODULE: 'off', GOFLAGS: '' }, undefined, runSignal);
        if (!helper.success) {
          results.push({ ...helper, output: 'Could not prepare Go test2json. ' + helper.output });
          break;
        }
      }
      const testProfile = join(ownedDirectory, `test-${index}.sb`);
      await writeFile(testProfile, verificationProfile(workspace, scratch, go, goRoot, moduleCache, {
        testBinary: binary, hiddenCache: compileCache,
      }), { mode: 0o400 });
      const filter = selection.tests.length ? [`-test.run=^(${selection.tests.join('|')})$`] : [];
      const launch = [SANDBOX_EXEC, '-f', testProfile, binary, '-test.v=test2json', '-test.timeout=90s', '-test.count=1', '-test.paniconexit0', ...filter];
      const run = await runGo(converter, ['-t', '-p', selection.package, ...launch],
        join(moduleDir, selection.package), testEnv, selection.tests, runSignal);
      addSamples(run, selection.package, 'Current');
      // A test body, not its name alone, identifies the observation.
      // Keep failure evidence across repeat passes, scoped to this baseline.
      for (const [name, outcome] of run.outcomes ?? []) {
        const hash = declarations.get(selection.package)?.get(name);
        if (!hash) { continue; }
        const label = selection.package + '/' + name;
        const key = label + ':' + hash;
        const prior = history.get(key);
        if (outcome === 'pass') {
          const kind = prior?.failed ? 'Previously failed, now passing'
            : prior?.last === 'pass' ? 'Only observed passing' : 'No earlier result';
          const names = transitions.get(kind) ?? [];
          names.push(label.slice(0, 180));
          transitions.set(kind, names);
        } else if (prior?.last === 'pass' && regressedTests.length < 3) {
          regressedTests.push(label);
        }
        history.set(key, {last: outcome, failed: outcome === 'fail' || !!prior?.failed});
      }
      results.push({ ...run, output: [compile.output, run.output].filter(Boolean).join('\n') });
      if (runSignal.aborted) { break; }
    }
    // Keep structured failure identities ahead of the bounded output tail.
    // In particular a verbose passing control may have displaced the failure.
    const failedNames = results.flatMap(item => [...(item.outcomes ?? [])]
      .filter(([, outcome]) => outcome === 'fail').map(([name]) => name))
      .filter(name => /^Test\w{1,120}$/.test(name)).slice(0, 3);
    const comparison: string[] = [];
    const originalPasses: string[] = [];
    const originalFailures: string[] = [];
    let comparisonIncomplete = false;
    const unavailableComparison = (reason: string) => {
      comparisonIncomplete = true;
      comparison.push(reason);
    };
    const observedPasses = results.reduce((count, result) => count + result.passedTests, 0);
    const currentGreen = results.every(result => result.success) && observedPasses > 0;
    if (focused && baseline && currentGreen && !runSignal.aborted) {
      // Only a current pass is authoritative. Recompile with original package
      // sources and the same tests. Never share a test-writable directory.
      const unavailable = 'Original package comparison unavailable. No regression evidence inferred.';
      const interrupted = () => runSignal.aborted
        ? 'Comparison cancelled with the run.' : 'Comparison deadline reached.';
      try {
        const initial = originals.get(baseline);
        if (!initial) {throw new Error('No snapshot.');}
        const overlay = await originalOverlay(initial, await packageSources(moduleDir, packages), compileScratch);
        const controlSignal = AbortSignal.any([runSignal, AbortSignal.timeout(15_000)]);
        for (const [index, selection] of selections.entries()) {
          if (!overlay) {break;}
          if (controlSignal.aborted) {unavailableComparison(unavailable + ' ' + interrupted()); break;}
          const binary = join(compileScratch, `original-${index}.test`);
          const compile = await runGo(SANDBOX_EXEC, ['-f', compileProfile, go, 'test', '-c', '-json',
            '-overlay=' + overlay, '-o', binary, selection.package], moduleDir, compileEnv, undefined, controlSignal);
          if (controlSignal.aborted) {unavailableComparison(unavailable + ' ' + interrupted()); break;}
          if (!compile.success) {
            unavailableComparison(unavailable + ' Could not compile ' + selection.package + ' against original sources.');
            continue;
          }
          const home = join(ownedDirectory, `control-${index}`);
          await mkdir(home);
          const profile = join(ownedDirectory, `control-${index}.sb`);
          await writeFile(profile, verificationProfile(workspace, home, go, goRoot, moduleCache, {
            testBinary: binary, hiddenCache: compileCache,
          }), {mode: 0o400});
          const launch = [SANDBOX_EXEC, '-f', profile, binary, '-test.v=test2json', '-test.timeout=10s', '-test.count=1',
            '-test.paniconexit0', `-test.run=^(${selection.tests.join('|')})$`];
          const control = await runGo(converter, ['-t', '-p', selection.package, ...launch],
            join(moduleDir, selection.package), {...testEnv, HOME: home, TMPDIR: home, GOCACHE: home, GIT_TEMPLATE_DIR: home},
            selection.tests, controlSignal);
          if (controlSignal.aborted) {unavailableComparison(unavailable + ' ' + interrupted()); break;}
          addSamples(control, selection.package, 'Original');
          for (const [outcome, label] of [['fail', 'Failed'], ['pass', 'Already passed']] as const) {
            const names = selection.tests.filter(name => control.outcomes?.get(name) === outcome)
              .slice(0, 3).map(name => selection.package + '/' + name);
            const observed = outcome === 'pass' ? originalPasses : originalFailures;
            observed.push(...names.slice(0, 3 - observed.length));
            if (names.length) {comparison.push(label + ' on original package sources: ' + names.join(', '));}
          }
          if (control.outcomes?.size !== selection.tests.length) {
            unavailableComparison(unavailable + ' Incomplete test results for ' + selection.package + '.');
          }
        }
      } catch {unavailableComparison(unavailable);}
    }
    const evidence = [...transitions].map(([kind, names]) =>
      kind + ': ' + names.slice(0, 3).join(', ') + (names.length > 3 ? ' (+' + (names.length - 3) + ')' : ''));
    if (comparison.length) {
      evidence.unshift(...comparison.slice(0, 6), 'Comparison only. Current tests and dependencies, original selected Go package sources. Check whether each already passing test reaches its intended defect.');
    }
    if (packagesWithoutChanges.length) {
      evidence.unshift('No focused test selected in: ' + packagesWithoutChanges.join(', ') +
        '. Check the requested behavior across package boundaries. Report the actual scope.');
    }
    if (focused && modifiedTests) {
      evidence.unshift(`Focused selection: ${addedTests} new, ${modifiedTests} modified existing.`);
    }
    evidence.unshift(...diagnostics);
    if (regressedTests.length) {
      evidence.unshift('Previously passed, now failing: ' + regressedTests.join(', ') +
        '. Inspect changes since the last pass and preserve the original assertions.');
    }
    if (failedNames.length) { evidence.unshift('Failed focused tests: ' + failedNames.join(', ')); }
    if (evidence.length) {
      evidence.push('Same test declarations in this run. Check each requested symptom against its assertion. Passing controls alone do not demonstrate a fix.');
    }
    return { success: !runSignal.aborted && currentGreen,
      metadata: focused ? {
        addedTests, modifiedTests,
        ...(buildFailure ? { buildFailure } : {}),
        ...(regressedTests.length ? {regressedTests} : {}),
        ...(failedNames.length ? {failedNames} : {}),
        ...(packagesWithoutChanges.length ? {packagesWithoutChanges} : {}),
        ...(comparisonIncomplete ? {comparisonIncomplete} : {}),
        ...(originalFailures.length && !runSignal.aborted ? {originalFailures} : {}),
        ...(originalPasses.length && !runSignal.aborted ? {originalPasses} : {}),
        passedNames: results.flatMap(item => item.metadata?.passedNames ?? []).slice(0, 3),
        selectedTests: selections.reduce((n, item) => n + item.tests.length, 0),
        passedTests: results.reduce((n, item) => n + (item.metadata?.passedTests ?? 0), 0),
      } : { passedTests: observedPasses },
      output: [...evidence, results.map(result => result.output).join('\n\n').slice(-OUTPUT_TAIL)].join('\n') };
  } catch (error) {
    const message = signal?.aborted ? 'Go verification was cancelled.' :
      error instanceof Error && !('code' in error) ? error.message : 'Go verification could not initialize its macOS sandbox or resolve the selected package paths.';
    return { success: false, output: message };
  } finally {
    if (ownedDirectory) { await rm(ownedDirectory, { recursive: true, force: true }).catch(() => undefined); }
  }
}

export interface GoVerificationSession {
  verify(root: string, spec: string, signal?: AbortSignal, baseline?: GoVerificationBaseline): Promise<VerificationResult>;
  close(): Promise<void>;
}

/** Reuse trusted build products during one agent run and dispose of them after its final check. */
export function createGoVerificationSession(): GoVerificationSession {
  const lifetime = new AbortController();
  const histories = new WeakMap<GoVerificationBaseline, TestHistory>();
  let pending = Promise.resolve();
  let cache: Promise<string> | undefined;
  let closing: Promise<void> | undefined;
  return {
    verify(root, spec, signal, baseline) {
      const cancellation = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      const history: TestHistory = baseline && histories.get(baseline) || new Map();
      if (baseline) { histories.set(baseline, history); }
      const result = pending.then(() => verifyWithCache(root, spec, cancellation, baseline, history,
        () => cache ??= mkdtemp('/private/tmp/kb-go-cache-')));
      pending = result.then(() => undefined, () => undefined);
      return result;
    },
    close() {
      lifetime.abort();
      return closing ??= pending.then(async () => {
        const directory = await cache?.catch(() => undefined);
        if (directory) { await rm(directory, { recursive: true, force: true }); }
      });
    },
  };
}

/** Execute an operator-selected, fixed Go package set under the host macOS sandbox. */
export async function verifyGo(root: string, spec: string, signal?: AbortSignal, baseline?: GoVerificationBaseline): Promise<VerificationResult> {
  const session = createGoVerificationSession();
  try { return await session.verify(root, spec, signal, baseline); }
  finally { await session.close(); }
}

/** An operator-selected check owns its baseline and resources across all tier attempts. */
export async function openGoVerification(root: string, check: string, signal: AbortSignal): Promise<VerificationProfile> {
  const baseline = await captureGoBaseline(root, check);
  const verifier = createGoVerificationSession();
  const name = 'verify_go';
  return {
    name,
    isolated: true,
    get guidance() { return createGoVerificationGuidance(); },
    changedOnly: check.endsWith('#changed'),
    close: () => verifier.close(),
    instructions: [
          'Use verify_go with {} in its own turn for the operator-selected Go check. Shell permission is separate.',
          'Start at the named package. Batch independent searches and narrow reads. Reuse earlier results instead of listing parent directories again.',
          'When regression tests are requested, write them early. Cover defaults, boundaries and unchanged behavior. Check the first coherent fix immediately. Use compiler and test diagnostics to guide repairs. Once the final checks pass and requirements are met, report promptly.',
          check.endsWith('#changed') ? 'Only new or changed top-level tests in the specified packages are selected. For requested fixes, start with a regression per symptom through the existing public behavior. Where permitted, run them before the fix. Check that each detects the defect, including the absence of unwanted side effects. Keep passing controls. State verification scope in the report.' : 'The selected packages must pass.',
        ].join(' '),
    pack: {
      id: 'run-verification', namespace: 'verification', version: '1.0.0', priority: 100,
      conflictPolicy: 'error',
      tools: [{
        definition: { type: 'function', function: {
          name, description: 'Run the operator-selected offline Go tests in isolation. Required after the last edit. Call alone with {} instead of shell_exec. Repair failures and rerun before reporting completion.',
          parameters: { type: 'object', properties: {} },
        } },
        verification: goVerificationRole,
        capability: 'verification', readOnly: false, concurrencySafe: false,
        execute: async input => {
          if (Object.keys(input).length) {
            return { success: false, error: 'verify_go takes no arguments. Use {} for the fixed test selection.' };
          }
          const result = await verifier.verify(root, check, signal, baseline);
          return result.success ? result : { ...result, error: result.output };
        },
      }],
    },
  };
}
