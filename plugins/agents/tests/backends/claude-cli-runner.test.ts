import { describe, expect, it } from 'vitest';
import { CLAUDE_BACKEND_CAPABILITIES, ClaudeCodeCliRunner, normalizeClaudeMcpName } from '../../src/backends/claude-cli-runner.js';
import type { ParsedVendorEvent } from '../../src/backends/base-cli-runner.js';
import type { CliRunnerConfig } from '../../src/backends/types.js';

class TestableClaudeRunner extends ClaudeCodeCliRunner {
  exposeBuildArgs(options: { readOnly: boolean; resumeVendorSessionId?: string }): string[] {
    return this.buildArgs(options);
  }

  exposeParseJsonLine(line: string): ParsedVendorEvent | ParsedVendorEvent[] | null {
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
    expect(CLAUDE_BACKEND_CAPABILITIES.usageSemantics).toBe('turn');
    expect(CLAUDE_BACKEND_CAPABILITIES.supportsExecuteWithPolicy).toEqual(['full']);
  });
});

describe('ClaudeCodeCliRunner', () => {
  it('builds stream-json CLI arguments with optional readOnly, resume, and model flags', () => {
    const runner = makeRunner();
    expect(runner.agentId).toBe('claude-cli');
    expect(runner.exposeBuildArgs({ readOnly: false })).toEqual([
      '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions',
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
          { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'README.md' } },
          { type: 'text', text: 'world' },
        ],
      },
    }))).toEqual([
      { textDelta: 'Hello ' },
      { toolStart: { id: 'tu-1', name: 'Read', input: { file_path: 'README.md' } } },
      { textDelta: 'world' },
    ]);

    expect(runner.exposeParseJsonLine(JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'thinking', thinking: 'Checking layout' }] },
    }))).toEqual({ thinkingDelta: 'Checking layout' });

    expect(runner.exposeParseJsonLine(JSON.stringify({
      type: 'result',
      result: 'Finished cleanly',
      usage: { input_tokens: 42, output_tokens: 18, cache_read_input_tokens: 10 },
    }))).toEqual({
      turn: 'completed',
      summary: 'Finished cleanly',
      cumulativeUsage: { inputTokens: 42, outputTokens: 18, cachedInputTokens: 10 },
    });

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

  it('parses multi-__ KB Labs MCP tool names and hyphenated MCP tool names accurately', () => {
    expect(normalizeClaudeMcpName('mcp__kb-a1b2c3__kb-labs-steward__steward_commitment_done_set')).toEqual({
      name: 'mcp.kb-a1b2c3.kb-labs-steward__steward_commitment_done_set',
      metadata: { mcpServerId: 'kb-a1b2c3', mcpOperation: 'direct' },
    });
    expect(normalizeClaudeMcpName('mcp__kb-a1b2c3__kb-labs__logs_summary')).toEqual({
      name: 'mcp.kb-a1b2c3.kb-labs__logs_summary',
      metadata: { mcpServerId: 'kb-a1b2c3', mcpOperation: 'direct' },
    });
    expect(normalizeClaudeMcpName('mcp__github__create-pull-request')).toEqual({
      name: 'mcp.github.create-pull-request',
      metadata: { mcpServerId: 'github', mcpOperation: 'direct' },
    });
    expect(normalizeClaudeMcpName('Read')).toEqual({ name: 'Read' });
  });

  // case: S-413.7
  it('correlates multi-block tool_use, MCP calls, Agent subagents, tool_result, and task notifications into TurnAssembler', async () => {
    const { TurnAssembler } = await import('../../src/core/planning/turn-assembler.js');
    const runner = makeRunner();
    const assembler = new TurnAssembler();
    const runId = 'r-claude-1';
    let lastTurn: ReturnType<TurnAssembler['processEvent']> = null;

    const feed = (line: Record<string, unknown>) => {
      const parsed = runner.exposeParseJsonLine(JSON.stringify(line));
      if (!parsed) { return; }
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of list) {
        const ts = new Date().toISOString();
        if (item.thinkingDelta) {
          lastTurn = assembler.processEvent({ type: 'thinking:chunk', timestamp: ts, agentId: 'claude-cli', runId, data: { content: item.thinkingDelta } }) ?? lastTurn;
        }
        if (item.textDelta) {
          lastTurn = assembler.processEvent({ type: 'llm:stream', timestamp: ts, agentId: 'claude-cli', runId, data: { chunk: item.textDelta } }) ?? lastTurn;
        }
        if (item.toolStart) {
          lastTurn = assembler.processEvent({
            type: 'tool:start', timestamp: ts, agentId: 'claude-cli', runId,
            toolCallId: item.toolStart.id,
            data: { toolName: item.toolStart.name, input: item.toolStart.input, ...(item.toolStart.metadata ? { metadata: item.toolStart.metadata } : {}) },
          }) ?? lastTurn;
        }
        if (item.toolEnd) {
          lastTurn = assembler.processEvent({
            type: 'tool:end', timestamp: ts, agentId: 'claude-cli', runId,
            toolCallId: item.toolEnd.id,
            data: { toolName: item.toolEnd.name, output: item.toolEnd.output, success: item.toolEnd.success, durationMs: item.toolEnd.durationMs ?? 0, ...(item.toolEnd.metadata ? { metadata: item.toolEnd.metadata } : {}) },
          }) ?? lastTurn;
        }
        if (item.subtaskStart) {
          lastTurn = assembler.processEvent({
            type: 'subtask:start', timestamp: ts, agentId: 'claude-cli', runId,
            data: { subtaskId: item.subtaskStart.id, description: item.subtaskStart.description, index: 0, total: 1, agentName: item.subtaskStart.agentName, external: item.subtaskStart.external },
          }) ?? lastTurn;
        }
        if (item.subtaskEnd) {
          lastTurn = assembler.processEvent({
            type: 'subtask:end', timestamp: ts, agentId: 'claude-cli', runId,
            data: { subtaskId: item.subtaskEnd.id, success: item.subtaskEnd.success, summary: item.subtaskEnd.summary },
          }) ?? lastTurn;
        }
      }
    };

    lastTurn = assembler.processEvent({ type: 'agent:start', timestamp: new Date().toISOString(), agentId: 'claude-cli', runId, data: { task: 'x', tier: 'claude', maxIterations: 1, toolCount: 0 } });
    feed({ type: 'system', session_id: 'cs-1' });
    feed({
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'Exploring repo' },
          { type: 'tool_use', id: 'mcp-1', name: 'mcp__kb_labs__workflow_list', input: { limit: 3 } },
          { type: 'tool_use', id: 'sub-1', name: 'Agent', input: { subagent_type: 'Explore', description: 'Find entry points' } },
        ],
      },
    });
    feed({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'mcp-1', content: [{ type: 'text', text: '["build"]' }] },
          { type: 'tool_result', tool_use_id: 'sub-1', content: 'Found src/index.ts' },
        ],
      },
    });
    feed({ type: 'system', subtype: 'task_started', task_id: 'bg-1', description: 'Background audit' });
    feed({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'completed', summary: 'All green' });
    lastTurn = assembler.processEvent({ type: 'agent:end', timestamp: new Date().toISOString(), agentId: 'claude-cli', runId, data: { success: true, summary: 'Done', iterations: 1, tokensUsed: 60, durationMs: 100, filesCreated: [], filesModified: [] } }) ?? lastTurn;

    expect(lastTurn).toBeTruthy();
    expect(lastTurn!.steps.filter((s) => s.type === 'thinking').map((s) => s.content)).toEqual(['Exploring repo']);
    const tools = lastTurn!.steps.filter((s) => s.type === 'tool_use');
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      toolCallId: 'mcp-1',
      toolName: 'mcp.kb_labs.workflow_list',
      status: 'done',
      success: true,
      output: '["build"]',
      metadata: { mcpServerId: 'kb_labs', mcpOperation: 'direct' },
    });
    const subs = lastTurn!.steps.filter((s) => s.type === 'subagent');
    expect(subs).toHaveLength(2);
    expect(subs[0]).toMatchObject({ id: 'sub-1', agentName: 'Explore', status: 'completed', summary: 'Found src/index.ts', external: true });
    expect(subs[1]).toMatchObject({ id: 'bg-1', status: 'completed', summary: 'All green', external: true });
  });

  // case: S-413.7
  it('preserves active tool correlation and emits task_started/task_notification even when session_id is present', () => {
    const runner = makeRunner();
    expect(runner.exposeParseJsonLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cs-init' }))).toEqual({
      vendorSessionId: 'cs-init',
    });
    const start = runner.exposeParseJsonLine(JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-keep', name: 'Read', input: { file_path: 'a.ts' } }] },
    }));
    expect(start).toMatchObject({ toolStart: { id: 'tu-keep', name: 'Read' } });

    // Task lifecycle system messages carrying session_id must NOT be discarded or wipe activeTools
    const taskStart = runner.exposeParseJsonLine(JSON.stringify({
      type: 'system', subtype: 'task_started', session_id: 'cs-init', task_id: 'tk-1', description: 'Scan files',
    }));
    expect(taskStart).toMatchObject({ subtaskStart: { id: 'tk-1', external: true } });

    const taskEnd = runner.exposeParseJsonLine(JSON.stringify({
      type: 'system', subtype: 'task_notification', session_id: 'cs-init', task_id: 'tk-1', status: 'completed', summary: 'Done',
    }));
    expect(taskEnd).toMatchObject({ subtaskEnd: { id: 'tk-1', success: true, summary: 'Done' } });

    // Preceding tool_use correlation must still resolve cleanly to Read
    const end = runner.exposeParseJsonLine(JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-keep', content: 'ok' }] },
    }));
    expect(end).toMatchObject({ toolEnd: { id: 'tu-keep', name: 'Read', output: 'ok', success: true } });

    // Agent tool_use + task_started/task_notification carrying tool_use_id must alias to one canonical subagent ID
    const agentStart = runner.exposeParseJsonLine(JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'agent-tu-9', name: 'Agent', input: { description: 'Audit' } }] },
    }));
    expect(agentStart).toMatchObject({ subtaskStart: { id: 'agent-tu-9', external: true } });
    const aliasedStart = runner.exposeParseJsonLine(JSON.stringify({
      type: 'system', subtype: 'task_started', session_id: 'cs-init', task_id: 'tk-alias-9', tool_use_id: 'agent-tu-9', description: 'Audit',
    }));
    expect(aliasedStart).toMatchObject({ subtaskStart: { id: 'agent-tu-9', external: true } });
    const aliasedEnd = runner.exposeParseJsonLine(JSON.stringify({
      type: 'system', subtype: 'task_notification', session_id: 'cs-init', task_id: 'tk-alias-9', status: 'completed', summary: 'All set',
    }));
    expect(aliasedEnd).toMatchObject({ subtaskEnd: { id: 'agent-tu-9', success: true, summary: 'All set' } });
  });
});
