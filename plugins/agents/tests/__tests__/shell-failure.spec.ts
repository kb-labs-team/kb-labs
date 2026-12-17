import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createEventRenderer } from '../../src/cli/ui/event-renderer.js';
import { shellFailure } from '../../src/contracts/shell-diagnostics.js';
import { execSync } from 'node:child_process';
import { createShellExecTool } from '../../src/tools/tools/execution/shell.js';
import type { ToolContext } from '../../src/tools/types.js';
import type { ToolResult } from '../../src/contracts/index.js';

vi.mock('node:child_process', () => ({
  execSync: vi.fn(),
}));

const mockExecSync = vi.mocked(execSync);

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
    ['warning: old version\n\x1b[31mHTTP 404: run not found\x1b[0m\nAuthorization: Bearer hidden-value', 'output', 'HTTP 404: run not found'],
    ['', 'Building…\nerror TS1234: missing type\nTests failed', 'error TS1234: missing type'],
    ['', '', 'No diagnostic output.'],
    ['fatal: expired token=hidden-value', 'PASSWORD=hidden-value', 'fatal: expired'],
  ])('preserves the exit and the actual cause %s', async (stderr, stdout, cause) => {
    mockExecSync.mockImplementation(() => { throw Object.assign(new Error('failed'), { stderr, stdout, status: 2 }); });
    const result = await createShellExecTool(ctx()).executor({ command: 'build' }) as ToolResult;
    expect(result).toMatchObject({ success: false, metadata: { exitCode: 2, errorCode: 'NON_ZERO_EXIT' } });
    expect(result.error).toContain('exit 2');
    expect(result.error).toContain(cause);
    expect(result.error).not.toMatch(/NON_ZERO_EXIT|grep\/head\/tail/);
    expect(JSON.stringify(result)).not.toMatch(/hidden-value|\\u001b/);
  });
});
