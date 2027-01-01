import { describe, expect, it } from 'vitest';
import { CLAUDE_BACKEND_CAPABILITIES, ClaudeCodeCliRunner } from '../../src/backends/claude-cli-runner.js';
import type { ParsedVendorEvent } from '../../src/backends/base-cli-runner.js';
import type { CliRunnerConfig } from '../../src/backends/types.js';

class TestableClaudeRunner extends ClaudeCodeCliRunner {
  exposeBuildArgs(options: { readOnly: boolean; resumeVendorSessionId?: string }): string[] {
    return this.buildArgs(options);
  }

  exposeParseJsonLine(line: string): ParsedVendorEvent | null {
    return this.parseJsonLine(line);
  }
}

function makeRunner(overrides: Partial<CliRunnerConfig> = {}): TestableClaudeRunner {
  return new TestableClaudeRunner({
    sessionId: 's-1',
    runId: 'r-1',
    tenantId: 'local',
    projectId: 'p-1',
    userId: 'u-1',
    workspaceId: 'w-1',
    workingDir: '/tmp',
    securedMode: false,
    mode: 'execute',
    toolPolicyMode: 'auto',
    accessProfileId: 'all',
    policyRevision: 1,
    ...overrides,
  });
}

describe('CLAUDE_BACKEND_CAPABILITIES', () => {
  it('declares frozen local CLI capabilities with resume and model selection', () => {
    expect(Object.isFrozen(CLAUDE_BACKEND_CAPABILITIES)).toBe(true);
    expect(CLAUDE_BACKEND_CAPABILITIES.id).toBe('claude');
    expect(CLAUDE_BACKEND_CAPABILITIES.kind).toBe('cli');
    expect(CLAUDE_BACKEND_CAPABILITIES.implemented).toBe(true);
    expect(CLAUDE_BACKEND_CAPABILITIES.localOnly).toBe(true);
    expect(CLAUDE_BACKEND_CAPABILITIES.streaming).toBe(true);
    expect(CLAUDE_BACKEND_CAPABILITIES.supportsResume).toBe(true);
    expect(CLAUDE_BACKEND_CAPABILITIES.supportsModelSelection).toBe(true);
    expect(CLAUDE_BACKEND_CAPABILITIES.supportsEffortSelection).toBe(false);
    expect(CLAUDE_BACKEND_CAPABILITIES.supportsExecuteWithPolicy).toEqual(['full']);
  });
});

describe('ClaudeCodeCliRunner', () => {
  it('builds stream-json CLI arguments with optional readOnly, resume, and model flags', () => {
    const runner = makeRunner();
    expect(runner.agentId).toBe('claude-cli');
    expect(runner.exposeBuildArgs({ readOnly: false })).toEqual([
      '-p', '--output-format', 'stream-json', '--verbose',
    ]);
    expect(runner.exposeBuildArgs({ readOnly: true, resumeVendorSessionId: 'sess-xyz' })).toEqual([
      '-p', '--output-format', 'stream-json', '--verbose',
      '--permission-mode', 'plan',
      '--resume', 'sess-xyz',
    ]);

    const modeled = makeRunner({ model: 'claude-sonnet-4' });
    expect(modeled.exposeBuildArgs({ readOnly: false })).toContain('--model');
    expect(modeled.exposeBuildArgs({ readOnly: false })).toContain('claude-sonnet-4');
  });

  it('parses system, assistant, result, and unknown JSONL events safely', () => {
    const runner = makeRunner();
    expect(runner.exposeParseJsonLine('not-json')).toBeNull();
    expect(runner.exposeParseJsonLine('null')).toBeNull();
    expect(runner.exposeParseJsonLine('[]')).toBeNull();
    expect(runner.exposeParseJsonLine('{}')).toBeNull();

    expect(runner.exposeParseJsonLine(JSON.stringify({ type: 'system', session_id: 'vs-123' }))).toEqual({
      vendorSessionId: 'vs-123',
    });

    expect(runner.exposeParseJsonLine(JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Hello ' },
          { type: 'tool_use', name: 'ignored' },
          { type: 'text', text: 'world' },
        ],
      },
    }))).toEqual({ textDelta: 'Hello world' });

    expect(runner.exposeParseJsonLine(JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'thinking', thinking: '...' }] },
    }))).toEqual({ ignore: true });

    expect(runner.exposeParseJsonLine(JSON.stringify({
      type: 'result',
      result: 'Finished cleanly',
    }))).toEqual({ turn: 'completed', summary: 'Finished cleanly' });

    expect(runner.exposeParseJsonLine(JSON.stringify({ type: 'result' }))).toEqual({ turn: 'completed' });

    expect(runner.exposeParseJsonLine(JSON.stringify({
      type: 'result',
      is_error: true,
      result: 'Rate limited',
    }))).toEqual({ error: 'Rate limited' });

    expect(runner.exposeParseJsonLine(JSON.stringify({
      type: 'result',
      is_error: true,
    }))).toEqual({ error: 'Claude Code CLI error' });

    expect(runner.exposeParseJsonLine(JSON.stringify({ type: 'rate_limit_event' }))).toEqual({ ignore: true });
  });
});
