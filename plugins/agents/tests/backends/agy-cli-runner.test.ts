import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGY_BACKEND_CAPABILITIES,
  AgyCliRunner,
  buildCliAllowedEnv,
  clearAgyModelCacheForTests,
  listAvailableBackends,
  normalizeAgyToolCall,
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

  it('normalizes direct eager mcp_<slot>_<tool> calls, falls back to streamed textDelta, and allows only config-dir env vars', async () => {
    expect(normalizeAgyToolCall('mcp_kb-a1b2c3_kb-labs__logs_summary', { limit: 5 })).toEqual({
      name: 'mcp.kb-a1b2c3.kb-labs__logs_summary',
      input: { limit: 5 },
      metadata: { mcpServerId: 'kb-a1b2c3', mcpOperation: 'direct' },
    });

    const filteredEnv = buildCliAllowedEnv({
      PATH: '/usr/bin',
      HOME: '/home/dev',
      XDG_CONFIG_HOME: '/home/dev/.config',
      CODEX_HOME: '/home/dev/.codex',
      CLAUDE_CONFIG_DIR: '/home/dev/.claude',
      KB_MCP_TOKEN: 'secret-token',
      GATEWAY_SECRET: 'secret-gw',
      OPENAI_API_KEY: 'sk-secret',
    });
    expect(filteredEnv.XDG_CONFIG_HOME).toBe('/home/dev/.config');
    expect(filteredEnv.CODEX_HOME).toBe('/home/dev/.codex');
    expect(filteredEnv.CLAUDE_CONFIG_DIR).toBe('/home/dev/.claude');
    expect(filteredEnv.KB_MCP_TOKEN).toBeUndefined();
    expect(filteredEnv.GATEWAY_SECRET).toBeUndefined();
    expect(filteredEnv.OPENAI_API_KEY).toBeUndefined();

    const dir = makeTempDir();
    const mockBin = writeExecutable(dir, 'mock-agy-stream-only', `#!/usr/bin/env node
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-stream' }));
console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Streamed fallback answer' } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-stream', status: 'SUCCESS', response: '' } }));
`);
    const runner = new AgyCliRunner({
      sessionId: 'sess-s',
      runId: 'run-s',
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
    });
    const result = await runner.execute('Hi');
    expect(result.success).toBe(true);
    expect(result.summary).toBe('Streamed fallback answer');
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

  // case: S-413.7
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
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 8, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'false' } } } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 8, state: 'ERROR', step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.05, tool_info: { name: 'run_command', error: 'Boom sk-55443322110099887766' } } }));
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
    expect(toolSteps).toHaveLength(3);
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
    expect(toolSteps[2]).toMatchObject({
      toolCallId: 'agy-step-8',
      toolName: 'run_command',
      status: 'done',
      success: false,
      durationMs: 50,
    });
    expect(String(toolSteps[2]?.output)).not.toContain('sk-55443322110099887766');
    expect(String(toolSteps[2]?.output)).toContain('[REDACTED]');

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

  // case: S-413.7
  it('never closes an active subagent on a system_message with an unmatched explicit sender ID', async () => {
    const dir = makeTempDir();
    const mockBin = writeExecutable(dir, 'mock-agy-sender', `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', () => {});
rl.on('close', () => {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'orch-2' }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'subagent', tool_name: 'invoke_subagent', subagent_info: { subagents: [{ type_name: 'research', role: 'Scanner', initial_prompt: 'Scan', conversation_id: 'sub-expected' }] } } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'system_message', sender_conversation_id: 'unrelated-conv' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'orch-2', status: 'ERROR', error: 'Stopped before subagent replied' } }));
});
`);

    const events: AgentEvent[] = [];
    const runner = new AgyCliRunner({
      sessionId: 's-snd', runId: 'r-snd', tenantId: 't1', projectId: 'p1', userId: 'u1',
      workspaceId: 'checkout', workingDir: dir, securedMode: false, mode: 'execute',
      toolPolicyMode: 'full', accessProfileId: 'all', policyRevision: 1, binaryPath: mockBin,
      onEvent: (ev) => events.push(ev),
    });
    const res = await runner.execute('Run');
    expect(res.success).toBe(false);
    // Unmatched sender must NOT emit success:true; only final ERROR result closes with success:false.
    const ends = events.filter((e) => e.type === 'subtask:end');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.data).toMatchObject({ subtaskId: 'agy-sub-1-0', success: false });
  });

  // case: S-413.7
  it('sanitizes decoded secrets in object keys, metadata, and oversized payloads in BaseCliAgentRunner', async () => {
    const { sanitizeToolInput, sanitizeToolMetadata, sanitizeSafeIdentifier } = await import('../../src/backends/base-cli-runner.js');
    const longKey = `sk-1234567890abcdef_${'k'.repeat(200)}`;
    const safeInput = sanitizeToolInput({ [longKey]: 'val sk-abcdef1234567890' });
    const keys = Object.keys(safeInput);
    expect(keys).toHaveLength(1);
    expect(keys[0]!.length).toBeLessThanOrEqual(128);
    expect(keys[0]).not.toContain('sk-1234567890abcdef');
    expect(String(safeInput[keys[0]!])).not.toContain('sk-abcdef1234567890');

    const safeMeta = sanitizeToolMetadata({
      mcpServerId: 'kb-sk-1234567890abcdef',
      mcpOperation: 'direct',
      summary: 'token sk-998877665544332211',
      structured: { nested: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig' },
    });
    expect(safeMeta?.mcpServerId).not.toContain('sk-1234567890abcdef');
    expect(safeMeta?.summary).not.toContain('sk-998877665544332211');
    expect(JSON.stringify(safeMeta?.structured)).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(sanitizeSafeIdentifier('id\nwith\u0000ctrl sk-1234567890abcdef')).not.toContain('\n');
    expect(sanitizeSafeIdentifier('id\nwith\u0000ctrl sk-1234567890abcdef')).not.toContain('sk-1234567890abcdef');
  });

  // case: S-413.7
  it('preserves strict chronological order for short interleaved text A -> thinking B -> text C -> tool in BaseCliAgentRunner', async () => {
    const dir = makeTempDir();
    const mockBin = writeExecutable(dir, 'mock-agy-order', `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', () => {});
rl.on('close', () => {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'ord-1' }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'text A' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'thinking', thinking_delta: 'thinking B' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'text C' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 4, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: 'a.ts' }, output: 'ok' } } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'ord-1', status: 'SUCCESS', response: 'text C' } }));
});
`);

    const events: AgentEvent[] = [];
    const runner = new AgyCliRunner({
      sessionId: 's-ord2', runId: 'r-ord2', tenantId: 't1', projectId: 'p1', userId: 'u1',
      workspaceId: 'checkout', workingDir: dir, securedMode: false, mode: 'execute',
      toolPolicyMode: 'full', accessProfileId: 'all', policyRevision: 1, binaryPath: mockBin,
      onEvent: (ev) => events.push(ev),
    });
    const res = await runner.execute('Order');
    expect(res.success).toBe(true);
    const trace = events
      .filter((e) => e.type === 'llm:stream' || e.type === 'thinking:chunk' || e.type === 'tool:start')
      .map((e) => e.type === 'llm:stream'
        ? `text:${(e.data as { chunk: string }).chunk}`
        : e.type === 'thinking:chunk'
          ? `think:${(e.data as { content: string }).content}`
          : `tool:${(e.data as { toolName: string }).toolName}`);
    expect(trace).toEqual(['text:text A', 'think:thinking B', 'text:text C', 'tool:read_file']);
  });

  // case: S-413.7
  it('redacts secrets split across interleaved text -> thinking -> text mode switches', async () => {
    const dir = makeTempDir();
    const mockBin = writeExecutable(dir, 'mock-agy-split-mode', `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', () => {});
rl.on('close', () => {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'split-mode-1' }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'kbl_pat_' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'thinking', thinking_delta: 'checking token' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'abcdefgh12345678 done' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'split-mode-1', status: 'SUCCESS', response: 'done' } }));
});
`);

    const events: AgentEvent[] = [];
    const runner = new AgyCliRunner({
      sessionId: 's-split-m', runId: 'r-split-m', tenantId: 't1', projectId: 'p1', userId: 'u1',
      workspaceId: 'checkout', workingDir: dir, securedMode: false, mode: 'execute',
      toolPolicyMode: 'full', accessProfileId: 'all', policyRevision: 1, binaryPath: mockBin,
      onEvent: (ev) => events.push(ev),
    });
    const res = await runner.execute('Split secret across mode switch');
    expect(res.success).toBe(true);
    const streamed = events
      .filter((e) => e.type === 'llm:stream')
      .map((e) => String((e.data as { chunk: string }).chunk))
      .join('');
    expect(streamed).not.toContain('kbl_pat_');
    expect(streamed).not.toContain('abcdefgh12345678');
    expect(streamed).toContain('[REDACTED]');

    // Verify intermediate KB Labs prefixes (`kbl_`, `kbl_pa`), delimiter-prefixed tokens, and ordinary word endings (`task`)
    const { StreamingSecretRedactor } = await import('../../src/backends/redactor.js');
    for (const [a, b, expected] of [
      ['kbl_', 'pat_abcdefgh12345678 done', '[REDACTED] done'],
      ['kbl_pa', 't_abcdefgh12345678 done', '[REDACTED] done'],
      ['kbl_pat_', 'abcdefgh12345678 done', '[REDACTED] done'],
      ['token=kbl', '_pat_abcdefgh12345678 done', 'token=[REDACTED] done'],
      ['token=kbl_pa', 't_abcdefgh12345678 done', 'token=[REDACTED] done'],
      ['url/kbr', 't_abcdefgh12345678 done', 'url/[REDACTED] done'],
      ['auth=sk', '-1234567890abcdef done', 'auth=[REDACTED] done'],
    ] as const) {
      const r = new StreamingSecretRedactor();
      const first = r.push(a) + r.flushIfSafe();
      const second = r.push(b) + r.flush();
      expect(first).toBe('');
      expect(second).toBe(expected);
    }
    const prose = new StreamingSecretRedactor();
    expect(prose.push('Finish task') + prose.flushIfSafe()).toBe('Finish task');
  });
});
