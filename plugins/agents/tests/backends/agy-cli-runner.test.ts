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
});
