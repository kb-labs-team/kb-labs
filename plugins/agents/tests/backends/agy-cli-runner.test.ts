import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGY_BACKEND_CAPABILITIES,
  AgyCliRunner,
  clearAgyModelCacheForTests,
  listAvailableBackends,
  parseAgyModelsOutput,
  resolveRunnerAccess,
  verifyCliBackend,
} from '../../src/backends/index.js';
import type { AgentEvent } from '../../src/contracts/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-agy-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(dir: string, name: string, source: string): string {
  const file = join(dir, name);
  writeFileSync(file, source, 'utf8');
  chmodSync(file, 0o755);
  return file;
}

afterEach(() => {
  clearAgyModelCacheForTests();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('AgyCliRunner & Runner Policy', () => {
  it('parses agy models output preserving full vendor IDs and ignoring spinners', () => {
    const raw = [
      '\x1b[2K\r⠋ Fetching...\r\x1b[2K\rgemini-4-neon-high            Gemini Neon (High)',
      'gemini-4-neon-medium          Gemini Neon (Medium)',
      'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
      'claude-opus-5-5-medium        Claude Opus 5.5 (Medium)',
      'gemini-4-neon-high            Duplicate ignored',
      'invalid line',
    ].join('\n');
    const models = parseAgyModelsOutput(raw);
    expect(models).toEqual([
      { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
      { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' },
      { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)' },
      { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
    ]);
  });

  it('delivers NDJSON stdin, streams redacted text_delta, handles turn usage, and persists binding on success', async () => {
    const dir = makeTempDir();
    const stdinLog = join(dir, 'stdin.log');
    const mockBin = writeExecutable(dir, 'mock-agy', `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let input = '';
rl.on('line', (line) => { input += line + '\\n'; });
rl.on('close', () => {
  fs.writeFileSync(${JSON.stringify(stdinLog)}, input, 'utf8');
  console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-123' }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Hello sk-123456' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '7890abcdef done' } }));
  console.log(JSON.stringify({ event: 'unknown_future_event', payload: {} }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-123', status: 'SUCCESS', response: 'All good', usage: { input_tokens: 120, output_tokens: 30, cache_read_tokens: 20 } } }));
});
`);

    const events: AgentEvent[] = [];
    const bindings: Array<{ vendorSessionId: string; cumulativeUsage?: unknown }> = [];
    const runner = new AgyCliRunner({
      sessionId: 'sess-1',
      runId: 'run-1',
      tenantId: 't1',
      projectId: 'p1',
      userId: 'u1',
      workspaceId: 'checkout',
      workingDir: dir,
      securedMode: false,
      mode: 'execute',
      toolPolicyMode: 'full',
      accessProfileId: 'all',
      policyRevision: 7,
      binaryPath: mockBin,
      model: 'gemini-4-neon-medium',
      systemInstructions: 'Be concise.',
      onEvent: (ev) => events.push(ev),
      onBinding: (b) => bindings.push(b),
    });

    const result = await runner.execute('Line 1\nLine 2 "quoted" привет');
    expect(result.success).toBe(true);
    expect(result.summary).toBe('All good');
    expect(result.tokensUsed).toBe(150);

    const stdinText = readFileSync(stdinLog, 'utf8').trim();
    expect(stdinText.split('\n')).toHaveLength(1);
    const parsedStdin = JSON.parse(stdinText) as { event: string; message: { content: string } };
    expect(parsedStdin.event).toBe('user');
    expect(parsedStdin.message.content).toContain('Be concise.');
    expect(parsedStdin.message.content).toContain('Line 1\nLine 2 "quoted" привет');

    const streamed = events
      .filter((e) => e.type === 'llm:stream')
      .map((e) => String((e.data as { chunk?: string }).chunk ?? ''))
      .join('');
    expect(streamed).not.toContain('sk-1234567890abcdef');
    expect(streamed).toContain('[REDACTED]');

    expect(bindings).toHaveLength(1);
    expect(bindings[0]?.vendorSessionId).toBe('conv-123');
    // Turn usage semantics must NOT store cumulativeUsage for subtraction on resume.
    expect(bindings[0]?.cumulativeUsage).toBeUndefined();
  });

  it('treats result.ERROR as failure even with exit code 0 and does not save binding', async () => {
    const dir = makeTempDir();
    const mockBin = writeExecutable(dir, 'mock-agy-err', `#!/usr/bin/env node
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-err' }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-err', status: 'ERROR', error: 'Quota exceeded' } }));
`);
    let bindingSaved = false;
    const runner = new AgyCliRunner({
      sessionId: 'sess-e',
      runId: 'run-e',
      tenantId: 't1',
      projectId: 'p1',
      userId: 'u1',
      workspaceId: 'checkout',
      workingDir: dir,
      securedMode: false,
      mode: 'execute',
      toolPolicyMode: 'full',
      accessProfileId: 'all',
      policyRevision: 1,
      binaryPath: mockBin,
      onBinding: () => { bindingSaved = true; },
    });

    const result = await runner.execute('Hi');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Quota exceeded');
    expect(bindingSaved).toBe(false);
  });

  it('blocks Ask and Plan mode on AGY because controlledReadOnly=false and interactive approval is unavailable', async () => {
    expect(AGY_BACKEND_CAPABILITIES.controlledReadOnly).toBe(false);
    expect(AGY_BACKEND_CAPABILITIES.supportsExecuteWithPolicy).toEqual(['full']);
    const dir = makeTempDir();
    const runner = new AgyCliRunner({
      sessionId: 's', runId: 'r', tenantId: 't', projectId: 'p', userId: 'u',
      workspaceId: 'w', workingDir: dir, securedMode: false,
      mode: 'execute', toolPolicyMode: 'ask', accessProfileId: 'all', policyRevision: 1,
    });
    await expect(runner.execute('Hi')).rejects.toThrow(/does not support "ask"/);
  });

  it('enforces disabled, allowlist policy, and securedMode fail-closed with zero spawns', async () => {
    const dir = makeTempDir();
    const marker = join(dir, 'spawned.txt');
    const mockBin = writeExecutable(dir, 'mock-agy-probe', `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes');
console.log('gemini-4-neon-high  Gemini Neon (High)');
`);

    // Passive discovery spawns zero subprocesses.
    const discovered = listAvailableBackends({ securedMode: false, config: { agy: { binaryPath: mockBin } } });
    const agyEntry = discovered.find((b) => b.id === 'agy');
    expect(agyEntry?.implemented).toBe(true);
    expect(agyEntry?.available).toBe(true);
    expect(() => readFileSync(marker)).toThrow();

    // Secured mode ignores allowlist & enabled:true and exposes only Native.
    const securedList = listAvailableBackends({
      securedMode: true,
      config: { policy: { mode: 'allowlist', allowedRunners: ['agy'] }, agy: { enabled: true, binaryPath: mockBin } },
    });
    expect(securedList.map((b) => b.id)).toEqual(['native']);
    expect(resolveRunnerAccess({
      backendId: 'agy',
      operation: 'execute',
      securedMode: true,
      config: { policy: { mode: 'allowlist', allowedRunners: ['agy'] }, agy: { enabled: true, binaryPath: mockBin } },
    }).allowed).toBe(false);

    // Local policy disabled / enabled:false blocks execution uniformly.
    expect(resolveRunnerAccess({
      backendId: 'agy',
      operation: 'execute',
      securedMode: false,
      config: { agy: { enabled: false, binaryPath: mockBin } },
    }).allowed).toBe(false);
    expect(resolveRunnerAccess({
      backendId: 'agy',
      operation: 'execute',
      securedMode: false,
      config: { policy: { mode: 'disabled', allowedRunners: [] }, agy: { binaryPath: mockBin } },
    }).allowed).toBe(false);
    expect(resolveRunnerAccess({
      backendId: 'agy',
      operation: 'execute',
      securedMode: false,
      config: { policy: { mode: 'allowlist', allowedRunners: ['codex'] }, agy: { binaryPath: mockBin } },
    }).allowed).toBe(false);

    // Explicit verify probes agy models and returns catalog directly.
    const verified = await verifyCliBackend({ backendId: 'agy', config: { agy: { binaryPath: mockBin } } });
    expect(verified.status).toBe('ready');
    expect(verified.models).toEqual([{ id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' }]);
  });

  // case: S-492.15
  it('streams orchestrator tools, MCP calls, thinking, subagents, and interleaved text into TurnAssembler with redaction', async () => {
    const { TurnAssembler } = await import('../../src/core/planning/turn-assembler.js');
    const dir = makeTempDir();
    const mockBin = writeExecutable(dir, 'mock-agy-orch', `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', () => {});
rl.on('close', () => {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'orch-1' }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'thinking', thinking_delta: 'Plan with sk-998877' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'thinking', thinking_delta: '665544332211 first' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '/repo/package.json', StartLine: 1, EndLine: 20 } } } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file', duration_seconds: 0.42, tool_info: { name: 'read_file', parameters: { Path: '/repo/package.json' }, output: 'name: demo sk-11223344556677889900' } } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'call_mcp_tool', tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 'kb-labs', ToolName: 'logs_summary', Arguments: { limit: 5 } } } } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'call_mcp_tool', duration_seconds: 0.15, tool_info: { name: 'call_mcp_tool', output: { ok: true } } } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 4, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Delegating research.' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 5, state: 'ACTIVE', step_type: 'subagent', tool_name: 'invoke_subagent', subagent_info: { subagents: [{ type_name: 'research', role: 'Repo Scanner', initial_prompt: 'Inspect package.json' }] } } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 5, state: 'DONE', step_type: 'subagent', tool_name: 'invoke_subagent', duration_seconds: 0.09, subagent_info: { subagents: [{ type_name: 'research', role: 'Repo Scanner', initial_prompt: 'Inspect package.json', conversation_id: 'sub-conv-9' }] } } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 6, state: 'DONE', step_type: 'system_message' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 7, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Package name is demo.' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'orch-1', status: 'SUCCESS', response: 'Package name is demo.', usage: { input_tokens: 50, output_tokens: 20 } } }));
});
`);

    const assembler = new TurnAssembler();
    const events: AgentEvent[] = [];
    let finalTurn: ReturnType<TurnAssembler['processEvent']> = null;
    const runner = new AgyCliRunner({
      sessionId: 's-orch',
      runId: 'r-orch',
      tenantId: 't1',
      projectId: 'p1',
      userId: 'u1',
      workspaceId: 'checkout',
      workingDir: dir,
      securedMode: false,
      mode: 'execute',
      toolPolicyMode: 'full',
      accessProfileId: 'all',
      policyRevision: 1,
      binaryPath: mockBin,
      model: 'gemini-pro-orchestrator',
      onEvent: (ev) => {
        events.push(ev);
        const snap = assembler.processEvent(ev);
        if (snap) { finalTurn = snap; }
      },
    });

    const result = await runner.execute('Inspect repo');
    expect(result.success).toBe(true);
    expect(finalTurn).toBeTruthy();

    const thinkingSteps = finalTurn!.steps.filter((s) => s.type === 'thinking');
    expect(thinkingSteps.length).toBeGreaterThanOrEqual(1);
    expect(thinkingSteps.map((s) => s.content).join('')).not.toContain('sk-998877665544332211');
    expect(thinkingSteps.map((s) => s.content).join('')).toContain('[REDACTED]');

    const toolSteps = finalTurn!.steps.filter((s) => s.type === 'tool_use');
    expect(toolSteps).toHaveLength(2);
    expect(toolSteps[0]).toMatchObject({
      toolCallId: 'agy-step-2',
      toolName: 'read_file',
      status: 'done',
      success: true,
      durationMs: 420,
    });
    expect(String(toolSteps[0]?.output)).not.toContain('sk-11223344556677889900');
    expect(String(toolSteps[0]?.output)).toContain('[REDACTED]');
    expect(toolSteps[1]).toMatchObject({
      toolCallId: 'agy-step-3',
      toolName: 'mcp.kb-labs.logs_summary',
      status: 'done',
      success: true,
      durationMs: 150,
      metadata: { mcpServerId: 'kb-labs', mcpOperation: 'direct' },
    });

    const subSteps = finalTurn!.steps.filter((s) => s.type === 'subagent');
    expect(subSteps).toHaveLength(1);
    expect(subSteps[0]).toMatchObject({
      id: 'agy-sub-5-0',
      turnId: 'sub-conv-9',
      agentName: 'Repo Scanner',
      task: 'Inspect package.json',
      status: 'completed',
      external: true,
    });

    const textSteps = finalTurn!.steps.filter((s) => s.type === 'text');
    expect(textSteps.length).toBeGreaterThanOrEqual(2);
    expect(textSteps[0]?.content).toBe('Delegating research.');
    expect(textSteps[textSteps.length - 1]?.content).toBe('Package name is demo.');

    // Top-level toolCallId correlation must be emitted on AgentEvent.
    const readStart = events.find((e) => e.type === 'tool:start' && e.toolCallId === 'agy-step-2');
    const readEnd = events.find((e) => e.type === 'tool:end' && e.toolCallId === 'agy-step-2');
    expect(readStart).toBeTruthy();
    expect(readEnd).toBeTruthy();
  });
});
