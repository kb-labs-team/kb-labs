/**
 * Subprocess integration tests for the cooperative ESM `node:module` `register()` sandbox.
 *
 * Verifies:
 * 1. Static and dynamic ESM imports of `node:child_process` (and unprefixed/other
 *    blocked built-ins) inside `pluginRootUrl` are denied with `PERMISSION_DENIED`.
 * 2. Explicitly permitted imports (`imports.allowed`) succeed.
 * 3. `imports.blocked` overrides `imports.allowed` (deny-first).
 * 4. Imports originating outside `pluginRootUrl` — including sibling prefix
 *    collisions (`/plugins/foo-evil` vs `/plugins/foo`) — are NOT blocked.
 * 5. Repeated `registerEsmSandbox()` calls in the same process are idempotent
 *    and update policy cleanly without crashing.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applySandboxPatches } from '../harden.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const SANDBOX_DIR = resolve(THIS_DIR, '..');
const DIST_SANDBOX_DIR = resolve(THIS_DIR, '../../../dist/sandbox');

/**
 * Stage stripped ESM copies of the sandbox modules inside the test temp dir so
 * spawned plain `node` processes can import them whether or not `dist/` is built.
 * When `dist/sandbox/esm-loader-hooks.js` exists, the real bundled hook is used.
 */
function prepareSubprocessModules(rootDir: string): { registerUrl: string; hooksUrl: string } {
  const buildDir = join(rootDir, 'esm-build');
  mkdirSync(buildDir, { recursive: true });
  for (const name of ['module-policy', 'esm-loader-hooks', 'esm-register'] as const) {
    const source = readFileSync(join(SANDBOX_DIR, `${name}.ts`), 'utf8');
    const stripped = stripTypeScriptTypes(source, { mode: 'strip' });
    writeFileSync(join(buildDir, `${name}.js`), stripped);
  }
  const builtHooks = join(DIST_SANDBOX_DIR, 'esm-loader-hooks.js');
  return {
    registerUrl: pathToFileURL(join(buildDir, 'esm-register.js')).href,
    hooksUrl: existsSync(builtHooks)
      ? pathToFileURL(builtHooks).href
      : pathToFileURL(join(buildDir, 'esm-loader-hooks.js')).href,
  };
}

interface SubprocessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function runNodeScript(scriptPath: string, cwd: string): Promise<SubprocessResult> {
  const child = spawn(process.execPath, [scriptPath], {
    cwd,
    env: { ...process.env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const exitCode = await new Promise<number>((resolveCode) => {
    child.on('close', (code) => resolveCode(code ?? 1));
  });
  return { exitCode, stdout, stderr };
}

describe('Cooperative ESM module sandbox (node:module register)', () => {
  let rootDir: string;
  let pluginDir: string;
  let siblingEvilDir: string;
  let registerUrl: string;
  let hooksUrl: string;

  beforeEach(() => {
    rootDir = join(tmpdir(), `kb-esm-sandbox-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    pluginDir = join(rootDir, 'plugins', 'foo');
    siblingEvilDir = join(rootDir, 'plugins', 'foo-evil');
    mkdirSync(pluginDir, { recursive: true });
    mkdirSync(siblingEvilDir, { recursive: true });
    writeFileSync(join(rootDir, 'package.json'), JSON.stringify({ type: 'module' }));
    ({ registerUrl, hooksUrl } = prepareSubprocessModules(rootDir));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('blocks static and dynamic ESM import("node:child_process") inside pluginRootUrl', async () => {
    const staticFixture = join(pluginDir, 'static-child-process.mjs');
    writeFileSync(staticFixture, `import 'node:child_process';\nexport const ok = true;\n`);

    const dynamicFixture = join(pluginDir, 'dynamic-child-process.mjs');
    writeFileSync(
      dynamicFixture,
      `export async function run() { return import('node:child_process'); }\n`,
    );

    const runner = join(rootDir, 'runner.mjs');
    writeFileSync(
      runner,
      `
import { registerEsmSandbox } from ${JSON.stringify(registerUrl)};

const violations = [];
const handle = await registerEsmSandbox({
  pluginRootUrl: ${JSON.stringify(pathToFileURL(pluginDir).href)},
  permissions: {},
  mode: 'enforce',
  hooksUrl: ${JSON.stringify(hooksUrl)},
  onViolation: (event) => violations.push(event),
});

const results = {};
try {
  await import(${JSON.stringify(pathToFileURL(staticFixture).href)});
  results.staticBlocked = false;
} catch (err) {
  results.staticBlocked = true;
  results.staticCode = err?.code;
  results.staticName = err?.name;
}

try {
  const mod = await import(${JSON.stringify(pathToFileURL(dynamicFixture).href)});
  await mod.run();
  results.dynamicBlocked = false;
} catch (err) {
  results.dynamicBlocked = true;
  results.dynamicCode = err?.code;
  results.dynamicName = err?.name;
}

await handle.deactivate();
await new Promise((r) => setTimeout(r, 25));
console.log(JSON.stringify({ results, violationCount: violations.length }));
`,
    );

    const res = await runNodeScript(runner, rootDir);
    expect(res.exitCode, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout.trim()) as {
      results: {
        staticBlocked: boolean;
        staticCode: string;
        staticName: string;
        dynamicBlocked: boolean;
        dynamicCode: string;
        dynamicName: string;
      };
      violationCount: number;
    };
    expect(payload.results).toEqual({
      staticBlocked: true,
      staticCode: 'PERMISSION_DENIED',
      staticName: 'PermissionError',
      dynamicBlocked: true,
      dynamicCode: 'PERMISSION_DENIED',
      dynamicName: 'PermissionError',
    });
    expect(payload.violationCount).toBeGreaterThanOrEqual(2);
  }, 10000);

  it('allows node:child_process when explicitly permitted and enforces imports.blocked precedence', async () => {
    const allowedFixture = join(pluginDir, 'allowed-child-process.mjs');
    writeFileSync(
      allowedFixture,
      `import { execFile } from 'node:child_process';\nexport const hasExecFile = typeof execFile === 'function';\n`,
    );

    const blockedFixture = join(pluginDir, 'blocked-override.mjs');
    writeFileSync(
      blockedFixture,
      `export async function run() { return import('node:path'); }\n`,
    );

    const runner = join(rootDir, 'runner.mjs');
    writeFileSync(
      runner,
      `
import { registerEsmSandbox } from ${JSON.stringify(registerUrl)};

const hooksUrl = ${JSON.stringify(hooksUrl)};
const pluginRootUrl = ${JSON.stringify(pathToFileURL(pluginDir).href)};

const handle1 = await registerEsmSandbox({
  pluginRootUrl,
  permissions: { imports: { allowed: ['node:child_process'] } },
  mode: 'enforce',
  hooksUrl,
});

const allowedMod = await import(${JSON.stringify(pathToFileURL(allowedFixture).href)});

// Second registration in same process updates policy idempotently without double-registering.
const handle2 = await registerEsmSandbox({
  pluginRootUrl,
  permissions: { imports: { allowed: ['node:path'], blocked: ['path'] } },
  mode: 'enforce',
  hooksUrl,
});

let overrideBlocked = false;
let overrideCode;
try {
  const blockedMod = await import(${JSON.stringify(pathToFileURL(blockedFixture).href)});
  await blockedMod.run();
} catch (err) {
  overrideBlocked = true;
  overrideCode = err?.code;
}

await handle2.deactivate();
console.log(JSON.stringify({
  hasExecFile: allowedMod.hasExecFile,
  secondUpdated: handle2.updated,
  overrideBlocked,
  overrideCode,
  firstActive: handle1.active,
}));
`,
    );

    const res = await runNodeScript(runner, rootDir);
    expect(res.exitCode, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout.trim()) as {
      hasExecFile: boolean;
      secondUpdated: boolean;
      overrideBlocked: boolean;
      overrideCode: string;
      firstActive: boolean;
    };
    expect(payload).toEqual({
      hasExecFile: true,
      secondUpdated: true,
      overrideBlocked: true,
      overrideCode: 'PERMISSION_DENIED',
      firstActive: true,
    });
  }, 10000);

  it('does not block imports from outside pluginRootUrl or sibling prefix collisions', async () => {
    const siblingFixture = join(siblingEvilDir, 'outside.mjs');
    writeFileSync(
      siblingFixture,
      `import { execFile } from 'node:child_process';\nexport const ok = typeof execFile === 'function';\n`,
    );

    const runner = join(rootDir, 'runner.mjs');
    writeFileSync(
      runner,
      `
import { execFile } from 'node:child_process';
import { registerEsmSandbox } from ${JSON.stringify(registerUrl)};

const handle = await registerEsmSandbox({
  pluginRootUrl: ${JSON.stringify(pathToFileURL(pluginDir).href)},
  permissions: {},
  mode: 'enforce',
  hooksUrl: ${JSON.stringify(hooksUrl)},
});

const siblingMod = await import(${JSON.stringify(pathToFileURL(siblingFixture).href)});
await handle.deactivate();
console.log(JSON.stringify({ hostOk: typeof execFile === 'function', siblingOk: siblingMod.ok }));
`,
    );

    const res = await runNodeScript(runner, rootDir);
    expect(res.exitCode, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout.trim()) as { hostOk: boolean; siblingOk: boolean };
    expect(payload).toEqual({ hostOk: true, siblingOk: true });
  }, 10000);

  it('blocks data: URL trampoline imports and newly blocked builtins (http2, module, sqlite)', async () => {
    const trampolineFixture = join(pluginDir, 'trampoline.mjs');
    writeFileSync(
      trampolineFixture,
      `
export async function tryDataUrl() {
  return import('data:text/javascript,export const x = 1;');
}
export async function tryHttp2() {
  return import('node:http2');
}
export async function tryModule() {
  return import('node:module');
}
export async function trySqlite() {
  return import('node:sqlite');
}
`,
    );

    const runner = join(rootDir, 'runner.mjs');
    writeFileSync(
      runner,
      `
import { registerEsmSandbox } from ${JSON.stringify(registerUrl)};

const violations = [];
const handle = await registerEsmSandbox({
  pluginRootUrl: ${JSON.stringify(pathToFileURL(pluginDir).href)},
  permissions: {},
  mode: 'enforce',
  hooksUrl: ${JSON.stringify(hooksUrl)},
  onViolation: (event) => violations.push(event),
});

const mod = await import(${JSON.stringify(pathToFileURL(trampolineFixture).href)});
const checks = {};
for (const [name, fn] of [
  ['dataUrl', mod.tryDataUrl],
  ['http2', mod.tryHttp2],
  ['module', mod.tryModule],
  ['sqlite', mod.trySqlite],
]) {
  try {
    await fn();
    checks[name] = { blocked: false };
  } catch (err) {
    checks[name] = { blocked: true, code: err?.code, name: err?.name };
  }
}

await handle.deactivate();
await new Promise((r) => setTimeout(r, 25));
console.log(JSON.stringify({ checks, violationCount: violations.length }));
`,
    );

    const res = await runNodeScript(runner, rootDir);
    expect(res.exitCode, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout.trim()) as {
      checks: Record<string, { blocked: boolean; code?: string; name?: string }>;
      violationCount: number;
    };
    expect(payload.checks).toEqual({
      dataUrl: { blocked: true, code: 'PERMISSION_DENIED', name: 'PermissionError' },
      http2: { blocked: true, code: 'PERMISSION_DENIED', name: 'PermissionError' },
      module: { blocked: true, code: 'PERMISSION_DENIED', name: 'PermissionError' },
      sqlite: { blocked: true, code: 'PERMISSION_DENIED', name: 'PermissionError' },
    });
    expect(payload.violationCount).toBeGreaterThanOrEqual(4);
  }, 10000);

  it('in compat mode blocks BLOCKED_BUILTINS while warning and allowing node:fs', async () => {
    const compatFixture = join(pluginDir, 'compat-check.mjs');
    writeFileSync(
      compatFixture,
      `
export async function loadFs() {
  const fs = await import('node:fs');
  return typeof fs.readFileSync === 'function';
}
export async function loadRepl() {
  return import('node:repl');
}
`,
    );

    const runner = join(rootDir, 'runner.mjs');
    writeFileSync(
      runner,
      `
import { registerEsmSandbox } from ${JSON.stringify(registerUrl)};

const violations = [];
const handle = await registerEsmSandbox({
  pluginRootUrl: ${JSON.stringify(pathToFileURL(pluginDir).href)},
  permissions: {},
  mode: 'compat',
  hooksUrl: ${JSON.stringify(hooksUrl)},
  onViolation: (event) => violations.push(event),
});

const mod = await import(${JSON.stringify(pathToFileURL(compatFixture).href)});
const fsAllowed = await mod.loadFs();
let replBlocked = false;
let replCode;
try {
  await mod.loadRepl();
} catch (err) {
  replBlocked = true;
  replCode = err?.code;
}

await handle.deactivate();
await new Promise((r) => setTimeout(r, 25));
console.log(JSON.stringify({
  fsAllowed,
  replBlocked,
  replCode,
  violations: violations.map((v) => ({ target: v.target, decision: v.decision })),
}));
`,
    );

    const res = await runNodeScript(runner, rootDir);
    expect(res.exitCode, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout.trim()) as {
      fsAllowed: boolean;
      replBlocked: boolean;
      replCode: string;
      violations: Array<{ target: string; decision: string }>;
    };
    expect(payload.fsAllowed).toBe(true);
    expect(payload.replBlocked).toBe(true);
    expect(payload.replCode).toBe('PERMISSION_DENIED');
    expect(payload.violations).toEqual(
      expect.arrayContaining([
        { target: 'node:fs', decision: 'allow' },
        { target: 'node:repl', decision: 'block' },
      ]),
    );
  }, 10000);

  it('blocks process.getBuiltinModule("node:inspector") and restores it on cleanup', () => {
    const proc = process as unknown as { getBuiltinModule?: (id: string) => unknown };
    if (typeof proc.getBuiltinModule !== 'function') {
      return;
    }
    const original = proc.getBuiltinModule;
    const violations: Array<{ target: string; decision: string }> = [];
    const restore = applySandboxPatches({
      permissions: {},
      mode: 'compat',
      onViolation: (event) => violations.push({ target: event.target, decision: event.decision }),
    });
    try {
      expect(() => proc.getBuiltinModule?.('node:inspector')).toThrow(/blocked/i);
      expect(violations).toEqual(
        expect.arrayContaining([{ target: 'node:inspector', decision: 'block' }]),
      );
    } finally {
      restore();
    }
    expect(proc.getBuiltinModule).toBe(original);
  });
});
