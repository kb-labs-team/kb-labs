import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createEventRenderer } from '../../src/cli/ui/event-renderer.js';
import { shellFailure } from '../../src/contracts/shell-diagnostics.js';
import { createShellExecTool } from '../../src/tools/tools/execution/shell.js';
import type { ToolContext } from '../../src/tools/types.js';
import type { ToolResult } from '../../src/contracts/index.js';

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
