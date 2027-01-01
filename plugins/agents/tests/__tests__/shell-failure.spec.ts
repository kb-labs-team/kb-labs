import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createEventRenderer } from '../../src/cli/ui/event-renderer.js';
import { shellFailure } from '../../src/contracts/shell-diagnostics.js';
import { createShellExecTool } from '../../src/tools/tools/execution/shell.js';
import type { ToolContext } from '../../src/tools/types.js';
import type { ToolResult } from '../../src/contracts/index.js';
import { ToolManager } from '../../src/core/tools/tool-manager.js';
import { ToolExecutor } from '../../src/core/core/tool-executor.js';
import { ContextMetaImpl } from '../../src/core/core/run-context.js';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';
import type { RunContext } from '../../src/sdk/index.js';

const mockShell = vi.hoisted(() => vi.fn());
vi.mock('execa', () => ({ execa: mockShell }));

function ctx(workingDir = '/test/project'): ToolContext {
  return { workingDir };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// case: S-364.34
it.each([false, true])('renders a failed shell call once in CLI, debug=%s', (showDebug) => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    createEventRenderer({ verbose: showDebug, showDebug })({
      timestamp: '2026-12-17', type: 'tool:end', toolCallId: 'call-1',
      data: { toolName: 'shell_exec', durationMs: 12, success: false,
        output: 'NON_ZERO_EXIT: Command failed with exit code 1\nNext step: Pipe through grep/head/tail',
        metadata: { exitCode: 1, stderr: 'HTTP 404: run not found\nAuthorization: Bearer hidden-value', stdout: 'Checking run 12' } },
    });
    const text = log.mock.calls.flat().join('\n');
    expect(text).toContain('exit 1');
    expect(text.match(/HTTP 404: run not found/g)).toHaveLength(1);
    expect(text).not.toMatch(/hidden-value|NON_ZERO_EXIT|grep\/head\/tail/);
    if (showDebug) { expect(text).toContain('Checking run 12'); }
  } finally { log.mockRestore(); }
});

describe('shell failure diagnostics', () => {
  it('keeps a redacted diagnostic when only the output survived persistence', () => {
    expect(shellFailure('shell_exec', 'exit 3 · HTTP 403: password=hidden-value', { exitCode: 3 }))
      .toMatchObject({ summary: 'HTTP 403: password=[REDACTED]', exitCode: 3 });
    expect(shellFailure('shell_exec', 'Tool policy: confirmation declined')).toBeUndefined();
  });
  it('handles long unbroken lines without losing the trailing diagnostic', () => {
    const stderr = 'x'.repeat(12000) + '\nfatal: missing input';
    expect(shellFailure('shell_exec', undefined, { exitCode: 2, stderr })?.summary).toBe('fatal: missing input');
  });

  it.each([
    ['⎯⎯ Failed Suites 1 ⎯⎯\n FAIL  src/tests/hello.test.ts\nError: Cannot find module ../hello.js', '', 'Error: Cannot find module ../hello.js'],
    ['◆  Error\n│\n│  Unknown command: scaffold plugin\n│  Run kb --help\n└  ✗', '', 'Unknown command: scaffold plugin'],
    ['FAIL src/view.test.ts\nTypeError: The URL must be of scheme file\n ❯ src/view.test.ts:23:31', '', 'TypeError: The URL must be of scheme file · src/view.test.ts:23:31'],
    ['Tests failed', 'error TS1234: missing type', 'error TS1234: missing type'],
    ['warning: old version\n\x1b[31mHTTP 404: run not found\x1b[0m\nAuthorization: Bearer hidden-value', 'output', 'HTTP 404: run not found'],
    ['', 'Building…\nerror TS1234: missing type\nTests failed', 'error TS1234: missing type'],
    ['', '', 'No diagnostic output.'],
    ['fatal: expired token=hidden-value', 'PASSWORD=hidden-value', 'fatal: expired'],
  ])('preserves the exit and the actual cause %s', async (stderr, stdout, cause) => {
    mockShell.mockImplementation(() => { throw Object.assign(new Error('failed'), { stderr, stdout, exitCode: 2 }); });
    const result = await createShellExecTool(ctx()).executor({ command: 'build' }) as ToolResult;
    expect(result).toMatchObject({ success: false, metadata: { exitCode: 2, errorCode: 'NON_ZERO_EXIT' } });
    expect(result.error).toContain('exit 2');
    expect(result.error).toContain(cause);
    expect(result.error).not.toMatch(/NON_ZERO_EXIT|grep\/head\/tail/);
    expect(JSON.stringify(result)).not.toMatch(/hidden-value|\\u001b/);
  });
});

// case: S-472.9
it('uses the installed platform CLI without embedding the plugin procedure in shell_exec', async () => {
  const { mkdir, mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { join, delimiter } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'platform-cli-'));
  const bin = join(root, '.kb/v2/bin');
  try {
    vi.stubEnv('KB_PLATFORM_ROOT', root);
    vi.stubEnv('PATH', '/other/bin');
    expect(createShellExecTool(ctx()).definition.function.description).not.toContain('kb scaffold');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'kb'), '#!/bin/sh\n', { mode: 0o755 });
    expect(createShellExecTool(ctx()).definition.function.description).toContain('npm');
    vi.stubEnv('PATH', root);
    await writeFile(join(root, 'pnpm'), '#!/bin/sh\n', { mode: 0o755 });
    const tool = createShellExecTool(ctx());
    expect(tool.definition.function.description).toContain('pnpm');
    expect(tool.definition.function.description).not.toMatch(/scaffold|Studio|plugin|fs_replace|jsdom|npm run verify/);
    mockShell.mockResolvedValueOnce({ stdout: '' });
    await tool.executor({ command: 'kb --help' });
    expect(mockShell).toHaveBeenCalledWith('kb --help', expect.objectContaining({
      extendEnv: false, shell: true, stdin: 'ignore',
      env: expect.objectContaining({ PATH: [bin, root].join(delimiter) }),
    }));
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

// case: S-364.34
it('shows the conflicting peer or missing dependency ahead of generic build output', () => {
  const peer = 'npm error peer vitest@"^3.2.6" from @kb-labs/devkit@2.120.1';
  const stderr = ['npm error code ERESOLVE', 'npm error Could not resolve dependency:', peer].join('\n');
  expect(shellFailure('shell_exec', '', { exitCode: 1, stderr })?.summary).toContain(peer);
  const stdout = "CLI Building entry: src/error.ts\nERROR in index.js\n× Module not found: Can't resolve 'dayjs'";
  expect(shellFailure('shell_exec', '', { exitCode: 1, stdout })?.summary).toContain("Can't resolve 'dayjs'");
});

// case: S-364.40
it.each([
  [127, 'sh: tsc: command not found', 'COMMAND_NOT_FOUND'],
  [126, 'sh: ./build: Permission denied', 'PERMISSION_DENIED'],
])('preserves the nested command diagnostic for exit %i', async (exitCode, stderr, code) => {
  mockShell.mockImplementation(() => { throw Object.assign(new Error('failed'), {
    exitCode, stderr: '\x1b[31m' + stderr + '\x1b[0m\nTOKEN=hidden-value', stdout: 'Running verify',
  }); });
  const result = await createShellExecTool(ctx()).executor({ command: 'npm run verify' }) as ToolResult;
  expect(result).toMatchObject({ success: false, metadata: { exitCode, errorCode: code } });
  expect(result.error).toContain('exit ' + exitCode);
  expect(result.error).toContain(stderr);
  expect(result.error).toContain('Running verify');
  expect(result.error).not.toContain('Command not found: npm run verify');
  expect(JSON.stringify(result)).not.toMatch(/hidden-value|\\u001b/);
});

// case: S-364.40
it('reports an exit code when a shell has no diagnostic', async () => {
  mockShell.mockImplementation(() => { throw Object.assign(new Error('failed'), { exitCode: 127 }); });
  const result = await createShellExecTool(ctx()).executor({ command: 'npm run verify' }) as ToolResult;
  expect(result.error).toContain('exit 127');
  expect(result.error).not.toContain('Command not found: npm run verify');
});

// case: S-364.40
it('delivers the nested failure in the model-facing tool output', async () => {
  mockShell.mockImplementation(() => { throw Object.assign(new Error('failed'), {
    exitCode: 127, stderr: 'sh: tsc: command not found\nTOKEN=hidden-value', stdout: 'Running verify',
  }); });
  const shell = createShellExecTool(ctx());
  const manager = new ToolManager();
  manager.register({
    id: 'shell-test', namespace: 'shell-test', version: '1.0.0', priority: 1, conflictPolicy: 'error',
    tools: [{ definition: shell.definition, execute: async (input, scope) => shell.executor(input, scope), capability: 'shell' }],
  });
  const run: RunContext = {
    task: 'verify', tier: 'medium', messages: [], tools: [], iteration: 1, maxIterations: 2,
    aborted: false, abortSignal: new AbortController().signal, requestId: 'request',
    meta: new ContextMetaImpl(), eventBus: createEventBus(), debug: false,
  };
  const [result] = await new ToolExecutor(manager, [], []).execute([
    { id: 'call', name: 'shell_exec', input: { command: 'npm run verify' } },
  ], run);
  expect(result).toMatchObject({ success: false, metadata: { exitCode: 127 } });
  expect(result?.output).toContain('exit 127');
  expect(result?.output).toContain('sh: tsc: command not found');
  expect(result?.output).toContain('Running verify');
  expect(result?.output).not.toMatch(/hidden-value|Command not found: npm run verify/);
});

// case: S-491.71
it.each([
  [' ❯ render node_modules/lib/render.js:4:1\n ❯ src/view.test.tsx:7:5', ' · src/view.test.tsx:7:5'],
  ['<div>example</div>\n ❯ node_modules/lib/index.js:2:1\n ❯ render src/view.test.tsx:10:46', ' · src/view.test.tsx:10:46'],
  [' ❯ node_modules/lib/index.js:2:1\n FAIL src/other.test.ts\nError: different\n ❯ src/other.test.ts:8:2', ''],
])('returns the local location from the same test failure %s', async (frames, suffix) => {
  const cause = 'ReferenceError: document is not defined';
  const stderr = [' FAIL src/view.test.tsx > renders', cause, frames].join('\n');
  mockShell.mockRejectedValueOnce(Object.assign(new Error('failed'), { stderr, exitCode: 1 }));
  const result = await createShellExecTool(ctx()).executor({ command: 'npm test' }) as ToolResult;
  expect(result.error).toBe('exit 1 · ' + cause + suffix);
  expect(result.metadata?.stderr).toContain(frames);
});
