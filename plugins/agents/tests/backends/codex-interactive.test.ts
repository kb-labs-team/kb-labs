import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { runIsolatedTurn } from '../../src/backends/codex-interactive.js';
import type { CliRunnerConfig } from '../../src/backends/types.js';
import type { AgentEvent, ToolPack } from '../../src/contracts/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeCodexServer(dir: string, scriptBody: string): string {
  const scriptPath = join(dir, 'fake-codex.mjs');
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeCorePack(): ToolPack {
  return {
    id: 'core',
    namespace: 'core',
    version: '1.0.0',
    priority: 1,
    conflictPolicy: 'error',
    source: 'builtin',
    permissions: [],
    capabilities: ['filesystem'],
    tools: [
      {
        name: 'fs_read',
        description: 'Read a file',
        capability: 'filesystem',
        readOnly: true,
        definition: {
          type: 'function',
          function: {
            name: 'fs_read',
            description: 'Read a file',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
            },
          },
        },
        execute: async (input: Record<string, unknown>) => ({
          success: true,
          output: `contents of ${String(input.path ?? '')}`,
        }),
      },
      {
        name: 'task_submit',
        description: 'Delegation tool must stay hidden',
        capability: 'delegation',
        readOnly: false,
        definition: {
          type: 'function',
          function: {
            name: 'task_submit',
            description: 'Delegation',
            parameters: { type: 'object', properties: {} },
          },
        },
        execute: async () => ({ success: true, output: 'nope' }),
      },
    ],
  };
}

function makeConfig(workingDir: string, onEvent: (e: AgentEvent) => void): CliRunnerConfig {
  return {
    sessionId: 'sess-codex-1',
    runId: 'run-codex-1',
    tenantId: 'local',
    projectId: 'proj-1',
    userId: 'user-1',
    workspaceId: 'ws-1',
    workingDir,
    sessionStorageDir: workingDir,
    securedMode: false,
    mode: 'execute',
    toolPolicyMode: 'ask',
    accessProfileId: 'all',
    policyRevision: 1,
    model: 'gpt-6-test',
    contextWindow: 128_000,
    timeoutMs: 5_000,
    onEvent,
  };
}

describe('runIsolatedTurn', () => {
  it('completes a dynamic-tool turn, records token usage snapshot, and hides delegation tools', async () => {
    const dir = makeTempDir('kb-codex-turn-');
    const server = makeFakeCodexServer(dir, `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let seenTools = [];
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1) {
    send({ id: 1, result: { ok: true } });
  } else if (msg.id === 2) {
    seenTools = msg.params.dynamicTools.map((t) => t.name);
    send({ id: 2, result: { isolatedDynamicTools: true, thread: { id: 'thr-1' } } });
  } else if (msg.id === 3) {
    send({ id: 3, result: { turn: { id: 'trn-1' } } });
    send({
      id: 99,
      method: 'item/tool/call',
      params: { threadId: 'thr-1', turnId: 'trn-1', callId: 'call-1', tool: 'fs_read', arguments: { path: 'README.md' } },
    });
  } else if (msg.id === 99) {
    send({
      method: 'thread/tokenUsage/updated',
      params: { threadId: 'thr-1', tokenUsage: { total: { inputTokens: 100, outputTokens: 25, cachedInputTokens: 40 } } },
    });
    send({
      method: 'item/completed',
      params: { threadId: 'thr-1', turnId: 'trn-1', item: { type: 'agentMessage', phase: 'final_answer', text: 'TOOLS=' + seenTools.join(',') } },
    });
    send({
      method: 'turn/completed',
      params: { threadId: 'thr-1', turn: { id: 'trn-1', status: 'completed' } },
    });
  }
});
`);

    const events: AgentEvent[] = [];
    let attached: ChildProcess | null = null;
    const ac = new AbortController();
    const result = await runIsolatedTurn(
      server,
      makeConfig(dir, (event) => { events.push(event); }),
      { packs: [makeCorePack()], confirm: async () => true },
      'Inspect README.md',
      ac.signal,
      (child) => { attached = child; },
      () => { ac.abort(); },
      () => { attached?.kill('SIGKILL'); },
    );

    expect(result.success).toBe(true);
    expect(result.summary).toBe('TOOLS=fs_read');
    expect(result.filesRead).toEqual(['README.md']);
    expect(result.tokensUsed).toBe(125);
    expect(attached).toBeNull();
    expect(events.map((e) => e.type)).toEqual(['agent:start', 'tool:start', 'tool:end', 'agent:end']);

    const snapPath = join(dir, '.kb', 'agents', 'sessions', 'sess-codex-1', 'context-snapshots.json');
    expect(existsSync(snapPath)).toBe(true);
    const snapRaw = readFileSync(snapPath, 'utf8');
    expect(snapRaw).toContain('Codex CLI (gpt-6-test)');
  });

  it('fails closed when Codex does not confirm isolatedDynamicTools', async () => {
    const dir = makeTempDir('kb-codex-unisolated-');
    const server = makeFakeCodexServer(dir, `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1) {
    send({ id: 1, result: { ok: true } });
  } else if (msg.id === 2) {
    send({ id: 2, result: { isolatedDynamicTools: false, thread: { id: 'thr-1' } } });
  }
});
`);

    const events: AgentEvent[] = [];
    let attached: ChildProcess | null = null;
    const ac = new AbortController();
    const result = await runIsolatedTurn(
      server,
      makeConfig(dir, (event) => { events.push(event); }),
      { packs: [makeCorePack()], confirm: async () => true },
      'Do work',
      ac.signal,
      (child) => { attached = child; },
      () => { ac.abort(); },
      () => { attached?.kill('SIGKILL'); },
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('isolated tools');
    expect(attached).toBeNull();
  });

  it('fails when server returns an error frame', async () => {
    const dir = makeTempDir('kb-codex-err-');
    const server = makeFakeCodexServer(dir, `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1) {
    send({ id: 1, error: { message: 'boom from server' } });
  }
});
`);

    let attached: ChildProcess | null = null;
    const ac = new AbortController();
    const result = await runIsolatedTurn(
      server,
      makeConfig(dir, () => {}),
      { packs: [makeCorePack()], confirm: async () => true },
      'Do work',
      ac.signal,
      (child) => { attached = child; },
      () => { ac.abort(); },
      () => { attached?.kill('SIGKILL'); },
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('boom from server');
  });

  it('sanitizes dotted/>64-char MCP wire names, emits MCP metadata/args, replies -32601 to unknown server requests, and captures redacted stderr', async () => {
    const dir = makeTempDir('kb-codex-mcp-');
    const longMcpTool = 'kb_labs_steward__steward_commitment_reminder_update_extra';
    const mcpPackA: ToolPack = {
      id: 'mcp:kb-server',
      source: 'mcp',
      mcpServerId: 'kb-server',
      namespace: 'mcp.kb-server',
      version: '1.0.0',
      priority: 30,
      conflictPolicy: 'namespace-prefix',
      tools: [{
        mcpOperation: 'direct',
        readOnly: true,
        definition: {
          type: 'function',
          function: {
            name: longMcpTool,
            description: 'Long MCP tool A',
            parameters: { type: 'object', properties: { query: { type: 'string' } } },
          },
        },
        execute: async (input: Record<string, unknown>) => ({
          success: true,
          output: `mcp-ok:${String(input.query ?? '')}`,
        }),
      }],
    };
    const mcpPackB: ToolPack = {
      id: 'mcp:kb-other',
      source: 'mcp',
      mcpServerId: 'kb-other',
      namespace: 'mcp.kb-other',
      version: '1.0.0',
      priority: 30,
      conflictPolicy: 'namespace-prefix',
      tools: [{
        mcpOperation: 'direct',
        readOnly: true,
        definition: {
          type: 'function',
          function: {
            name: longMcpTool,
            description: 'Long MCP tool B (forces mcp.kb-server.<tool>)',
            parameters: { type: 'object', properties: {} },
          },
        },
        execute: async () => ({ success: true, output: 'other' }),
      }],
    };
    const server = makeFakeCodexServer(dir, `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let mcpWireName = '';
let unsupportedReply = null;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1) {
    send({ id: 1, result: { ok: true } });
  } else if (msg.id === 2) {
    const names = msg.params.dynamicTools.map((t) => t.name);
    if (names.some((n) => !/^[a-zA-Z0-9_-]{1,64}$/.test(n))) {
      process.stderr.write('invalid wire name in dynamicTools\\n');
      process.exit(1);
    }
    mcpWireName = names.find((n) => n.startsWith('mcp_kb-server_')) || '';
    send({ id: 2, result: { isolatedDynamicTools: true, thread: { id: 'thr-2' } } });
  } else if (msg.id === 3) {
    send({ id: 3, result: { turn: { id: 'trn-2' } } });
    send({ id: 77, method: 'experimental/unknownPing', params: {} });
  } else if (msg.id === 77) {
    unsupportedReply = msg.error;
    send({
      id: 99,
      method: 'item/tool/call',
      params: { threadId: 'thr-2', turnId: 'trn-2', callId: 'call-mcp-1', tool: mcpWireName, arguments: { query: 'hello' } },
    });
  } else if (msg.id === 99) {
    send({
      method: 'item/completed',
      params: { threadId: 'thr-2', turnId: 'trn-2', item: { type: 'agentMessage', phase: 'final_answer', text: 'ERR=' + String(unsupportedReply?.code) + ':' + msg.result.contentItems[0].text } },
    });
    send({ method: 'turn/completed', params: { threadId: 'thr-2', turn: { id: 'trn-2', status: 'completed' } } });
  }
});
`);

    const events: AgentEvent[] = [];
    let attached: ChildProcess | null = null;
    const ac = new AbortController();
    const result = await runIsolatedTurn(
      server,
      makeConfig(dir, (e) => { events.push(e); }),
      { packs: [makeCorePack(), mcpPackA, mcpPackB], confirm: async () => true },
      'Call MCP',
      ac.signal,
      (child) => { attached = child; },
      () => { ac.abort(); },
      () => { attached?.kill('SIGKILL'); },
    );

    expect(result.success).toBe(true);
    expect(result.summary).toBe('ERR=-32601:mcp-ok:hello');
    const toolStart = events.find((e) => e.type === 'tool:start');
    expect((toolStart?.data as { input?: Record<string, unknown> })?.input).toEqual({ query: 'hello' });
    expect((toolStart?.data as { metadata?: Record<string, unknown> })?.metadata).toEqual({
      mcpServerId: 'kb-server',
      mcpOperation: 'direct',
    });

    const fakeToken = ['kbl', 'pat', 'secretvalue1234567890'].join('_');
    const stderrServer = makeFakeCodexServer(dir, `
process.stderr.write('fatal auth error ' + ${JSON.stringify(fakeToken)} + '\\n');
process.exit(1);
`);
    const stderrResult = await runIsolatedTurn(
      stderrServer,
      makeConfig(dir, () => {}),
      { packs: [makeCorePack()], confirm: async () => true },
      'Fail',
      new AbortController().signal,
      () => {},
      () => {},
      () => {},
    );
    expect(stderrResult.success).toBe(false);
    expect(stderrResult.error).toContain('fatal auth error');
    expect(stderrResult.error).not.toContain(fakeToken);
  });
});
