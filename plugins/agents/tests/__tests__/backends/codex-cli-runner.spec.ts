/**
 * Deterministic mock-CLI tests for `CodexCliRunner` and `BaseCliAgentRunner` (`S-413.4`).
 *
 * IMPORTANT: Never invokes any real external vendor CLI binary (`codex`, `agy`, `claude`, `gemini`).
 * Uses a temporary executable Node script passed via `binaryPath`.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventUsage, summarizeUsage } from '../../../src/rest/session-usage.js';
import { CodexCliRunner } from '../../../src/backends/codex-cli-runner.js';
import { buildCliAllowedEnv } from '../../../src/backends/env-allowlist.js';
import { listAvailableBackends } from '../../../src/backends/registry.js';
import type { AgentEvent } from '../../../src/contracts/index.js';
import type { VendorSessionBinding } from '../../../src/backends/types.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockCliScript(dir: string, code: string): string {
  const scriptPath = join(dir, 'mock-codex.mjs');
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${code}\n`, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('S-413.4 CodexCliRunner (deterministic mock CLI)', () => {
  // case: S-413.4
  it('hides all CLI backends in secured mode and rejects CLI execution before spawn', async () => {
    const dir = makeTempDir('kb-mock-sec-');
    const markerFile = join(dir, 'spawned.txt');
    const binaryPath = makeMockCliScript(dir, `
      import fs from 'node:fs';
      fs.writeFileSync(${JSON.stringify(markerFile)}, 'ran');
    `);

    const prevSec = process.env.KB_SECURED_MODE;
    delete process.env.KB_SECURED_MODE;
    try {
      const list = listAvailableBackends({ securedMode: true, config: { codex: { enabled: true, binaryPath } } });
      expect(list.map((b) => b.id)).toEqual(['native']);

      const runner = new CodexCliRunner({
        sessionId: 's1',
        runId: 'r1',
        tenantId: 't1',
        projectId: 'p1',
        userId: 'u1',
        workspaceId: 'checkout',
        workingDir: dir,
        securedMode: true,
        mode: 'plan',
        toolPolicyMode: 'ask',
        accessProfileId: 'read-only',
        policyRevision: 1,
        binaryPath,
      });

      await expect(runner.execute('hello')).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      if (prevSec !== undefined) { process.env.KB_SECURED_MODE = prevSec; }
    }
  });

  // case: S-413.4
  it('forwards only allowlisted env vars and rejects execute under ask/auto before spawn', async () => {
    const env = buildCliAllowedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/tmp/home',
      KB_API_TOKEN: 'secret-kb',
      GATEWAY_INTERNAL_SECRET: 'secret-gw',
      KB_MCP_TOKEN: 'secret-mcp',
      OPENAI_API_KEY: 'mock-provider-key-excluded',
      NODE_OPTIONS: '--require evil.js',
      LD_PRELOAD: '/tmp/evil.so',
      GIT_SSH_COMMAND: 'ssh -o ProxyCommand=evil',
    });
    expect(Object.keys(env).sort()).toEqual(['HOME', 'PATH']);

    const dir = makeTempDir('kb-mock-policy-');
    const binaryPath = makeMockCliScript(dir, `process.exit(0);`);

    for (const toolPolicyMode of ['ask', 'auto'] as const) {
      const runner = new CodexCliRunner({
        sessionId: 's1',
        runId: 'r1',
        tenantId: 'local',
        projectId: 'p1',
        userId: 'local-op',
        workspaceId: 'checkout',
        workingDir: dir,
        securedMode: false,
        mode: 'execute',
        toolPolicyMode,
        accessProfileId: 'all',
        policyRevision: 1,
        binaryPath,
      });
      await expect(runner.execute('edit file')).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
    }
  });

  // case: S-413.4
  it('runs plan/read-only with stdin prompt, sanitized env, normalized events, and split-secret redaction', async () => {
    const dir = makeTempDir('kb-mock-ro-');
    const prevSecret = process.env.KB_API_TOKEN;
    process.env.KB_API_TOKEN = 'kbl_pat_MUST_NOT_LEAK_ENV';

    const binaryPath = makeMockCliScript(dir, `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      const stdin = fs.readFileSync(0, 'utf8');
      const hasSecretEnv = 'KB_API_TOKEN' in process.env;
      const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      emit({ type: 'thread.started', thread_id: 'codex-thread-42' });
      emit({ type: 'item.started', item: { type: 'command_execution', command: 'git status' } });
      emit({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: JSON.stringify({ args, stdin, hasSecretEnv }), exit_code: 0 } });
      // Split secret across two stdout chunks
      process.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"token kbl_pat_');
      setTimeout(() => {
        process.stdout.write('SPLIT1234567890 done"}}\\n');
        emit({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });
      }, 20);
    `);

    try {
      const events: AgentEvent[] = [];
      let capturedBinding: VendorSessionBinding | undefined;
      const runner = new CodexCliRunner({
        sessionId: 'sess-ro',
        runId: 'run-ro',
        tenantId: 'local',
        projectId: 'proj-1',
        userId: 'local-op',
        workspaceId: 'checkout',
        workingDir: dir,
        securedMode: false,
        mode: 'plan',
        toolPolicyMode: 'ask',
        accessProfileId: 'read-only',
        policyRevision: 1,
        binaryPath,
        onEvent: (e) => events.push(e),
        onBinding: (b) => { capturedBinding = b; },
      });

      const result = await runner.execute('Summarize repo architecture');
      expect(result.success).toBe(true);
      expect(result.tokensUsed).toBe(15);
      expect(capturedBinding?.vendorSessionId).toBe('codex-thread-42');
      expect(capturedBinding?.canonicalCwd).toBe(realpathSync(dir));

      const toolEnd = events.find((e) => e.type === 'tool:end');
      const output = JSON.parse(String(toolEnd?.data?.output));
      expect(output.args).toEqual(['exec', '--json', '--sandbox', 'read-only', '-']);
      expect(output.stdin).toBe('Summarize repo architecture');
      expect(output.hasSecretEnv).toBe(false);

      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain('SPLIT1234567890');
      expect(serialized).toContain('[REDACTED]');
    } finally {
      if (prevSecret === undefined) { delete process.env.KB_API_TOKEN; }
      else { process.env.KB_API_TOKEN = prevSecret; }
    }
  });

  // case: S-413.4
  it('supports full-policy execute, requestStop(), and workspace-bound resume vs reset', async () => {
    const dirA = makeTempDir('kb-mock-exec-a-');
    const dirB = makeTempDir('kb-mock-exec-b-');
    const binaryPath = makeMockCliScript(dirA, `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      const stdin = fs.readFileSync(0, 'utf8');
      if (stdin.includes('SLEEP')) {
        setTimeout(() => process.exit(0), 30000);
      } else {
        process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(args) } }) + '\\n');
        console.log(JSON.stringify({ type: 'turn.completed' }));
        process.exit(0);
      }
    `);

    const binding: VendorSessionBinding = {
      tenantId: 'local',
      projectId: 'proj-1',
      userId: 'local-op',
      sessionId: 'sess-1',
      vendorId: 'codex',
      vendorSessionId: 'prev-thread-77',
      workspaceId: 'checkout',
      canonicalCwd: realpathSync(dirA),
      profileId: 'all',
      policyRevision: 1,
    };

    // Matching binding -> resume
    const matched = new CodexCliRunner({
      sessionId: 'sess-1',
      runId: 'r2',
      tenantId: 'local',
      projectId: 'proj-1',
      userId: 'local-op',
      workspaceId: 'checkout',
      workingDir: dirA,
      securedMode: false,
      mode: 'execute',
      toolPolicyMode: 'full',
      accessProfileId: 'all',
      policyRevision: 1,
      binaryPath,
      existingBinding: binding,
    });
    const resMatched = await matched.execute('continue');
    expect(resMatched.success).toBe(true);
    expect(JSON.parse(resMatched.summary)).toEqual([
      'exec', '--sandbox', 'workspace-write', 'resume', 'prev-thread-77', '--json', '-',
    ]);

    // Mismatched workingDir -> fresh session without resume
    const mismatched = new CodexCliRunner({
      sessionId: 'sess-1',
      runId: 'r3',
      tenantId: 'local',
      projectId: 'proj-1',
      userId: 'local-op',
      workspaceId: 'checkout',
      workingDir: dirB,
      securedMode: false,
      mode: 'execute',
      toolPolicyMode: 'full',
      accessProfileId: 'all',
      policyRevision: 1,
      binaryPath,
      existingBinding: binding,
    });
    const resMismatched = await mismatched.execute('fresh');
    expect(resMismatched.success).toBe(true);
    expect(JSON.parse(resMismatched.summary)).toEqual([
      'exec', '--json', '--sandbox', 'workspace-write', '-',
    ]);

    // Stop terminates sleeping process cleanly
    const stopper = new CodexCliRunner({
      sessionId: 'sess-stop',
      runId: 'r-stop',
      tenantId: 'local',
      projectId: 'proj-1',
      userId: 'local-op',
      workspaceId: 'checkout',
      workingDir: dirA,
      securedMode: false,
      mode: 'plan',
      toolPolicyMode: 'ask',
      accessProfileId: 'read-only',
      policyRevision: 1,
      binaryPath,
    });
    const execPromise = stopper.execute('SLEEP');
    setTimeout(() => stopper.requestStop(), 50);
    const stoppedRes = await execPromise;
    expect(stoppedRes.success).toBe(false);
    expect(stoppedRes.summary).toContain('stopped');
  });

  // case: S-413.4
  // case: S-473.29
  it('ignores lifecycle/warning/unknown JSON events without leaking raw JSON and separates commentary from final_answer', async () => {
    const dir = makeTempDir('kb-mock-events-');
    const binaryPath = makeMockCliScript(dir, `
      const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      process.stderr.write('WARNING: This thread is configured to ask a human for approval.\\n');
      emit({ type: 'thread.started', thread_id: 'thread-clean-1' });
      emit({ type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'deprecated flag', severity: 'warning' } });
      emit({ type: 'turn.started' });
      emit({ type: 'item.started', item: { id: 'item_1', type: 'reasoning' } });
      emit({ type: 'item.completed', item: { id: 'item_1', type: 'reasoning', text: 'thinking' } });
      emit({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'Checking package.json.', phase: 'commentary' } });
      emit({ type: 'item.started', item: { id: 'item_3', type: 'tool_call', tool: 'exec' } });
      emit({ type: 'item.completed', item: { id: 'item_3', type: 'tool_call', tool: 'exec' } });
      emit({ type: 'future.unknown_event', payload: { ok: true } });
      emit({ type: 'item.completed', item: { id: 'item_4', type: 'agent_message', text: '@kb-labs/monorepo', phase: 'final_answer' } });
      emit({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } });
    `);

    const events: AgentEvent[] = [];
    const runner = new CodexCliRunner({
      sessionId: 'sess-clean',
      runId: 'run-clean',
      tenantId: 'local',
      projectId: 'proj-1',
      userId: 'local-op',
      workspaceId: 'checkout',
      workingDir: dir,
      securedMode: false,
      mode: 'plan',
      toolPolicyMode: 'ask',
      accessProfileId: 'read-only',
      policyRevision: 1,
      binaryPath,
      onEvent: (e) => events.push(e),
    });

    const result = await runner.execute('read package name');
    expect(result.success).toBe(true);
    expect(result.summary).toBe('@kb-labs/monorepo');
    expect(result.tokensUsed).toBe(120);

    const streamed = events
      .filter((e) => e.type === 'llm:stream')
      .map((e) => String(e.data.chunk))
      .join('');
    expect(streamed).toBe('Checking package.json.\n@kb-labs/monorepo');
    expect(streamed).not.toContain('{"type":');
    expect(streamed).not.toContain('deprecated flag');
    expect(streamed).not.toContain('thinking');
  });

  // case: S-413.4
  it('marks turn.failed as failure with the vendor error message', async () => {
    const dir = makeTempDir('kb-mock-fail-');
    const binaryPath = makeMockCliScript(dir, `
      process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: 'model quota exceeded' } }) + '\\n');
    `);

    const runner = new CodexCliRunner({
      sessionId: 'sess-fail',
      runId: 'run-fail',
      tenantId: 'local',
      projectId: 'proj-1',
      userId: 'local-op',
      workspaceId: 'checkout',
      workingDir: dir,
      securedMode: false,
      mode: 'plan',
      toolPolicyMode: 'ask',
      accessProfileId: 'read-only',
      policyRevision: 1,
      binaryPath,
    });

    const result = await runner.execute('trigger failure');
    expect(result.success).toBe(false);
    expect(result.error).toContain('model quota exceeded');
  });
});

describe('Codex isolated Ask bridge', () => {
  // case: S-370.108
  // case: S-473.42
  // case: S-413.5
  // case: S-365.8
  it.each(['diagnosis', 'approve', 'batch', 'decline', 'stop', 'legacy', 'unknown', 'expired', 'closed', 'progress-only'])('handles %s without granting headless write access', async scenario => {
    const dir = makeTempDir('kb-codex-ask-');
    const first = scenario === 'batch' ? '.kb/plugins/demo/src/page.ts' : 'one.txt';
    const second = '.kb/plugins/demo/src/data.ts';
    const binaryPath = makeMockCliScript(dir, `
      import {createInterface} from 'node:readline';
      const send = x => console.log(JSON.stringify(x));
      if (!process.argv.includes('app-server')) process.exit(1);
      const scenario = ${JSON.stringify(scenario)};
      createInterface({input:process.stdin}).on('line', line => {
        const {id,method,params,result} = JSON.parse(line);
        if (method === 'initialize') send({id,result:{}});
        if (method === 'thread/start') {
          if (!params.isolatedDynamicTools || !params.ephemeral || params.dynamicTools.length !== 1) process.exit(2);
          send({id,result:{thread:{id:'t'},isolatedDynamicTools:scenario!=='legacy'}});
        }
        if (method === 'turn/start') {
          if (scenario === 'legacy') process.exit(3);
          if (scenario === 'closed') process.exit(0);
          send({id,result:{turn:{id:'a'}}});
          send({id:42,method:'item/tool/call',params:{threadId:'t',turnId:'a',callId:'1',tool:scenario==='unknown'?'other':scenario==='diagnosis'?'shell_exec':'fs_write',arguments:{
            path:${JSON.stringify(first)},content:'hi',
            ...(scenario==='batch'?{additionalFiles:[{path:${JSON.stringify(second)},content:'text'}]}:{})
          }}});
        }
        if (id===42 && result) {
          send({method:'thread/tokenUsage/updated',params:{threadId:'t',turnId:'a',
            tokenUsage:{total:{inputTokens:21,outputTokens:4,cachedInputTokens:0}}}});
          send({method:'item/completed',params:{threadId:'t',turnId:'a',item:{type:'agentMessage',text:'final',phase:scenario==='progress-only'?'commentary':'final_answer'}}});
          send({method:'turn/completed',params:{threadId:'t',turn:{status:'completed',id:'a'}}});
        }
      });
    `);
    const events: AgentEvent[] = [];
    let writes = 0;
    let prompts = 0;
    const runner = new CodexCliRunner({
      sessionId: 's1', runId: 'r1', tenantId: 'local', projectId: 'p1', userId: 'op',
      workspaceId: 'checkout', workingDir: dir, securedMode: false, mode: 'execute',
      toolPolicyMode: 'ask', accessProfileId: 'dev', policyRevision: 1, binaryPath, timeoutMs: 3000,
      onEvent: event => events.push(event),
      interactive: {
        packs: [{ id: 'core', namespace: 'core', priority: 100, version: '1', conflictPolicy: 'error', tools: [{
          definition: { type: 'function', function: { name: 'plugin_propose_enable', description: 'propose',
            parameters: { type: 'object', properties: {} } } },
          capability: 'mcp_settings', execute: async () => { throw new Error('Dev cannot manage settings'); },
        }, { definition: { type:'function', function: { name: scenario === 'diagnosis' ? 'shell_exec' : 'fs_write', description: 'write', parameters: { type: 'object', properties: {} } } },
          capability: scenario === 'diagnosis' ? 'shell' : 'filesystem', execute: async () => {
            if (scenario === 'diagnosis') { return { success: false, error: 'exit 127' }; }
            writes++; return { success: true, output: 'done',
            metadata: scenario === 'batch' ? { changeSnapshots: [
              { filePath: first, changeSnapshot: { operation: 'write', afterContent: 'hi' } },
              { filePath: second, changeSnapshot: { operation: 'write', beforeContent: 'old', afterContent: 'text' } },
            ] } : { changeSnapshot: { operation: 'write', afterContent: 'hi' } } }; } }] }],
        confirm: async request => {
          prompts++;
          expect(request.input.path).toBe(first);
          if (scenario === 'stop') runner.requestStop();
          if (scenario === 'expired') throw new Error('expired');
          return scenario !== 'decline';
        },
      },
    });
    const result = await runner.execute('write one file');
    const accepted = scenario === 'approve' || scenario === 'batch';
    expect(writes).toBe(accepted || scenario === 'progress-only' ? 1 : 0);
    expect(prompts).toBe(['legacy', 'unknown', 'closed'].includes(scenario) ? 0 : 1);
    expect(result.success).toBe(accepted);
    if (accepted) {
      expect(eventUsage(events)).toEqual([expect.objectContaining({
        granularity: 'turn', inputTokens: 21, outputTokens: 4, cachedTokens: 0, costUsd: null,
      })]);
    }
    if (scenario === 'batch') {
      expect(result.fileChanges).toMatchObject([{ filePath: first }, { filePath: second }]);
      expect(result.filesCreated).toEqual([first]);
      expect(result.filesModified).toEqual([second]);
    } else if (scenario === 'approve' || scenario === 'progress-only') {
      expect(result.fileChanges).toMatchObject([{ filePath: 'one.txt', operation: 'write', isNew: true }]);
      expect(result.filesCreated).toEqual(['one.txt']);
    } else {
      expect(result.fileChanges ?? []).toHaveLength(0);
    }
    const end = events.find(event => event.type === 'agent:end');
    if (scenario === 'diagnosis') {
      expect(end?.data).toMatchObject({success: false, answer: 'final', summary: expect.stringContaining('shell_exec')});
    } else if (!accepted) {
      expect(end?.data).not.toHaveProperty('answer');
    }
    if (scenario === 'legacy') expect(result.summary).toMatch(/isolat/i);
  });
});

// case: S-473.42
it.each(['empty', 'text', 'answer', 'progress', 'end', 'failed', 'exit', 'ok', 'reversed'] as const)(
  'requires a final message and a successful terminal event (%s)', async mode => {
    const dir = makeTempDir('kb-backend-terminal-');
    const events: AgentEvent[] = [];
    const binaryPath = makeMockCliScript(dir, `
      const mode = ${JSON.stringify(mode)};
      const send = x => console.log(JSON.stringify(x));
      if (mode === 'text') console.log('starting');
      if (mode === 'reversed') send({ type: 'turn.completed' });
      if (!['empty','text','end'].includes(mode)) send({ type: 'item.completed', item: {
        type: 'agent_message', phase: mode === 'progress' ? 'commentary' : 'final_answer', text: 'message'
      } });
      if (mode === 'failed') send({type: 'turn.failed', error: {message: 'check interrupted'}});
      if (['progress','end','ok','exit'].includes(mode)) send({type:'turn.completed'});
      if (mode === 'exit') process.exitCode = 1;
    `);
    const runner = new CodexCliRunner({
      sessionId: 's1', runId: 'r1', tenantId: 'local', projectId: 'p1', userId: 'op',
      workspaceId: 'checkout', workingDir: dir, securedMode: false, mode: 'plan',
      toolPolicyMode: 'ask', accessProfileId: 'read-only', policyRevision: 1, binaryPath,
      onEvent: e => events.push(e),
    });
    const result = await runner.execute('inspect');
    expect(result.success).toBe(mode === 'ok');
    expect(events.filter(e => e.type === 'agent:end').map(e => e.data.success)).toEqual([result.success]);
    if (mode === 'ok') { expect(result.summary).toBe('message'); }
    else { expect(result.error).toMatch(/final|completion|interrupted|exit/i); }
  });

// case: S-370.108
it('attributes cumulative vendor usage to the matching resumed turn only', async () => {
  const workingDir = makeTempDir('kb-backend-counters-');
  const events: AgentEvent[] = [];
  let binding: VendorSessionBinding | undefined;
  const binaryPath = makeMockCliScript(workingDir, `
    import fs from 'node:fs';
    const counters = JSON.parse(fs.readFileSync(0,'utf8'));
    const send = x => console.log(JSON.stringify(x));
    send({type:'thread.started', thread_id:'private-thread'});
    send({type:'item.completed', item:{type:'agent_message',text:'private-output'}});
    send({type:'turn.completed', usage:counters});
  `);
  async function execute(runId: string, counters?: Record<string, number>) {
    const runner = new CodexCliRunner({
      sessionId: 's1', runId, tenantId: 'local', projectId: 'p1', userId: 'op',
      workspaceId: 'checkout', workingDir, securedMode: false, mode: 'plan',
      toolPolicyMode: 'ask', accessProfileId: 'read-only', policyRevision: 1, binaryPath,
      onEvent: e => events.push(e), onBinding: b => { binding = b; }, existingBinding: binding,
    });
    const result = await runner.execute(JSON.stringify(counters ?? null));
    expect(result.success).toBe(true);
    return result;
  }
  await execute('first', { input_tokens: 100, cached_input_tokens: 30, output_tokens: 9 });
  const next = await execute('second', { input_tokens: 150, cached_input_tokens: 65, output_tokens: 15 });
  expect(next.tokensUsed).toBe(56);
  const records = eventUsage(events);
  expect(records).toHaveLength(2);
  expect(records[1]).toMatchObject({
    granularity: 'turn', runId: 'second', inputTokens: 50, outputTokens: 6, cachedTokens: 35, costUsd: null,
  });
  const usage = summarizeUsage(records);
  expect(usage.totals).toEqual({ inputTokens: 150, outputTokens: 15, cachedTokens: 65, costUsd: null });
  expect(JSON.stringify(usage)).not.toContain('private');
  await execute('reset', { input_tokens: 2, output_tokens: 2 });
  await execute('gap');
  await execute('no-base', { input_tokens: 100, cached_input_tokens: 45, output_tokens: 20 });
  expect(eventUsage(events).slice(2)).toEqual(['reset', 'gap', 'no-base'].map(runId => expect.objectContaining({
    runId, inputTokens: null, cachedTokens: null, outputTokens: null,
  })));
  expect(summarizeUsage(eventUsage(events)).totals.inputTokens).toBeNull();
});

// case: S-369.22, S-413.4, S-413.5
it('runs Codex interactive Auto (Tier 0 auto, Tier 1 session dev trust + manifest invalidation) and fails closed headless', async () => {
  const dir = makeTempDir('kb-codex-auto-');
  const binaryPath = makeMockCliScript(dir, `
    import {createInterface} from 'node:readline';
    const send = x => console.log(JSON.stringify(x));
    if (!process.argv.includes('app-server')) process.exit(1);
    const calls = [
      { id: 101, tool: 'fs_write', arguments: { path: 'src/ok.ts', content: 'export const a = 1;' } },
      { id: 102, tool: 'shell_exec', arguments: { command: 'pnpm test' } },
      { id: 103, tool: 'shell_exec', arguments: { command: 'pnpm test' } },
      { id: 104, tool: 'fs_write', arguments: { path: 'package.json', content: '{}' } },
      { id: 105, tool: 'shell_exec', arguments: { command: 'pnpm test' } },
    ];
    let idx = 0;
    const next = () => {
      const c = calls[idx++];
      if (c) {
        send({ id: c.id, method: 'item/tool/call', params: { threadId: 't', turnId: 'a', callId: String(c.id), tool: c.tool, arguments: c.arguments } });
      } else {
        send({ method: 'item/completed', params: { threadId: 't', turnId: 'a', item: { type: 'agentMessage', text: 'auto done', phase: 'final_answer' } } });
        send({ method: 'turn/completed', params: { threadId: 't', turn: { status: 'completed', id: 'a' } } });
      }
    };
    createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, result } = JSON.parse(line);
      if (method === 'initialize') send({ id, result: {} });
      if (method === 'thread/start') send({ id, result: { thread: { id: 't' }, isolatedDynamicTools: true } });
      if (method === 'turn/start') { send({ id, result: { turn: { id: 'a' } } }); next(); }
      if (typeof id === 'number' && id >= 101 && result) next();
    });
  `);

  // 1. Headless auto without interactive bridge must fail closed before spawn.
  const headless = new CodexCliRunner({
    sessionId: 's-headless', runId: 'r-headless', tenantId: 'local', projectId: 'p1', userId: 'op',
    workspaceId: 'checkout', workingDir: dir, securedMode: false, mode: 'execute',
    toolPolicyMode: 'auto', accessProfileId: 'all', policyRevision: 1, binaryPath,
  });
  await expect(headless.execute('run auto headless')).rejects.toThrow(/requires Studio confirmations/i);

  // 2. Interactive Codex Auto: Tier 0 writes silently, Tier 1 asks once, reuses grant, invalidates on package.json write.
  let devTrust = false;
  let manifestInvalidations = 0;
  const prompts: Array<{ tool: string; command?: string }> = [];
  const runner = new CodexCliRunner({
    sessionId: 's-auto', runId: 'r-auto', tenantId: 'local', projectId: 'p1', userId: 'op',
    workspaceId: 'checkout', workingDir: dir, securedMode: false, mode: 'execute',
    toolPolicyMode: 'auto', accessProfileId: 'all', policyRevision: 1, binaryPath, timeoutMs: 5000,
    interactive: {
      packs: [{
        id: 'core', namespace: 'core', priority: 100, version: '1', conflictPolicy: 'error',
        tools: [
          {
            definition: { type: 'function', function: { name: 'fs_write', description: 'write', parameters: { type: 'object', properties: {} } } },
            capability: 'filesystem',
            execute: async () => ({ success: true, output: 'written' }),
          },
          {
            definition: { type: 'function', function: { name: 'shell_exec', description: 'shell', parameters: { type: 'object', properties: {} } } },
            capability: 'shell',
            execute: async () => ({ success: true, output: 'tests ok' }),
          },
        ],
      }],
      isDevCommandApproved: async () => devTrust,
      onManifestTouched: async () => { manifestInvalidations += 1; devTrust = false; },
      confirm: async (req, _assessment, opts) => {
        prompts.push({ tool: req.name, command: typeof req.input.command === 'string' ? req.input.command : undefined });
        expect(opts?.allowedDecisions).toContain('approve_session_dev_commands');
        if (prompts.length === 1) { devTrust = true; }
        return true;
      },
    },
  });
  const result = await runner.execute('run auto sequence');
  expect(result.success).toBe(true);
  expect(prompts).toEqual([
    { tool: 'shell_exec', command: 'pnpm test' },
    { tool: 'shell_exec', command: 'pnpm test' },
  ]);
  expect(manifestInvalidations).toBe(1);
});

// case: S-413.7
it('normalizes headless Codex reasoning, MCP, file_change, web_search, todo_list, and collab subagent events into TurnAssembler', async () => {
  const { TurnAssembler } = await import('../../../src/core/planning/turn-assembler.js');
  const dir = makeTempDir('kb-codex-events-');
  const binaryPath = makeMockCliScript(dir, `
    import {createInterface} from 'node:readline';
    const rl = createInterface({ input: process.stdin });
    rl.on('line', () => {});
    rl.on('close', () => {
      const send = x => console.log(JSON.stringify(x));
      send({ type: 'thread.started', thread_id: 'thr-ev' });
      send({ type: 'turn.started' });
      send({ type: 'item.completed', item: { id: 'rs-1', type: 'reasoning', summary: ['Check repo sk-1234567890abcdef'] } });
      send({ type: 'item.started', item: { id: 'mcp-1', type: 'mcp_tool_call', server: 'kb-labs', tool: 'logs_summary', arguments: { limit: 3 } } });
      send({ type: 'item.completed', item: { id: 'mcp-1', type: 'mcp_tool_call', server: 'kb-labs', tool: 'logs_summary', status: 'completed', result: { errors: 0 } } });
      send({ type: 'item.started', item: { id: 'fc-1', type: 'file_change', changes: [{ path: 'src/app.ts', kind: 'update' }, { path: 'src/b.ts', kind: 'add' }] } });
      send({ type: 'item.completed', item: { id: 'fc-1', type: 'file_change', status: 'completed', changes: [{ path: 'src/app.ts', kind: 'update' }, { path: 'src/b.ts', kind: 'add' }] } });
      send({ type: 'item.started', item: { id: 'ws-1', type: 'web_search', query: 'kb labs docs' } });
      send({ type: 'item.completed', item: { id: 'ws-1', type: 'web_search', query: 'kb labs docs' } });
      send({ type: 'item.completed', item: { id: 'td-1', type: 'todo_list', items: [{ text: 'Audit events', completed: true }] } });
      send({ type: 'item.started', item: { id: 'cb-1', type: 'collab_tool_call', tool: 'spawn_agent', role: 'Reviewer', prompt: 'Check diff', receiver_thread_ids: ['sub-thr-1'] } });
      send({ type: 'item.completed', item: { id: 'cb-2', type: 'collab_tool_call', tool: 'wait', agents_states: { 'sub-thr-1': { status: 'completed' } } } });
      send({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', phase: 'final_answer', text: 'All normalized.' } });
      send({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });
    });
  `);

  const assembler = new TurnAssembler();
  const events: AgentEvent[] = [];
  let finalTurn: ReturnType<TurnAssembler['processEvent']> = null;
  const runner = new CodexCliRunner({
    sessionId: 's-ev', runId: 'r-ev', tenantId: 'local', projectId: 'p1', userId: 'op',
    workspaceId: 'checkout', workingDir: dir, securedMode: false, mode: 'plan',
    toolPolicyMode: 'ask', accessProfileId: 'read-only', policyRevision: 1, binaryPath,
    onEvent: (ev) => {
      events.push(ev);
      finalTurn = assembler.processEvent(ev) ?? finalTurn;
    },
  });

  const res = await runner.execute('inspect');
  expect(res.success).toBe(true);
  expect(finalTurn).toBeTruthy();

  const thinking = finalTurn!.steps.filter((s) => s.type === 'thinking').map((s) => s.content).join('');
  expect(thinking).toContain('[REDACTED]');
  expect(thinking).not.toContain('sk-1234567890abcdef');

  const toolNames = finalTurn!.steps.filter((s) => s.type === 'tool_use').map((s) => s.toolName);
  expect(toolNames).toEqual(['mcp.kb-labs.logs_summary', 'fs_patch', 'web_search', 'update_plan']);
  const mcpStep = finalTurn!.steps.find((s) => s.type === 'tool_use' && s.toolName === 'mcp.kb-labs.logs_summary');
  expect(mcpStep).toMatchObject({ toolCallId: 'mcp-1', metadata: { mcpServerId: 'kb-labs', mcpOperation: 'direct' } });

  const subs = finalTurn!.steps.filter((s) => s.type === 'subagent');
  expect(subs).toHaveLength(1);
  expect(subs[0]).toMatchObject({ id: 'cb-1', turnId: 'sub-thr-1', agentName: 'Reviewer', status: 'completed', external: true });
  expect(events.some((e) => e.type === 'tool:start' && e.toolCallId === 'fc-1')).toBe(true);
});

// case: S-413.7
it('emits streaming message deltas, reasoning deltas, and top-level toolCallId in strict chronological order in Codex interactive mode', async () => {
  const { TurnAssembler } = await import('../../../src/core/planning/turn-assembler.js');
  const dir = makeTempDir('kb-codex-int-delta-');
  const binaryPath = makeMockCliScript(dir, `
    import {createInterface} from 'node:readline';
    const send = x => console.log(JSON.stringify(x));
    if (!process.argv.includes('app-server')) process.exit(1);
    createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, result } = JSON.parse(line);
      if (method === 'initialize') send({ id, result: {} });
      if (method === 'thread/start') send({ id, result: { thread: { id: 't' }, isolatedDynamicTools: true } });
      if (method === 'turn/start') {
        send({ id, result: { turn: { id: 'a' } } });
        send({ method: 'item/reasoning/summaryTextDelta', params: { threadId: 't', turnId: 'a', itemId: 'r1', delta: 'Thinking deeply' } });
        send({ method: 'item/agentMessage/delta', params: { threadId: 't', turnId: 'wrong-turn', delta: 'STRAY_TURN_LEAK' } });
        send({ id: 201, method: 'item/tool/call', params: { threadId: 't', turnId: 'a', callId: 'call-xyz', tool: 'fs_read', arguments: { path: 'a.ts' } } });
      }
      if (id === 201 && result) {
        send({ method: 'item/agentMessage/delta', params: { threadId: 't', turnId: 'a', delta: 'Streamed reply' } });
        send({ method: 'item/completed', params: { threadId: 't', turnId: 'a', item: { type: 'agentMessage', text: 'Streamed reply', phase: 'final_answer' } } });
        send({ method: 'turn/completed', params: { threadId: 't', turn: { status: 'completed', id: 'a' } } });
      }
    });
  `);
  const assembler = new TurnAssembler();
  const events: AgentEvent[] = [];
  let finalTurn: ReturnType<TurnAssembler['processEvent']> = null;
  const runner = new CodexCliRunner({
    sessionId: 's-int-d', runId: 'r-int-d', tenantId: 'local', projectId: 'p1', userId: 'op',
    workspaceId: 'checkout', workingDir: dir, securedMode: false, mode: 'execute',
    toolPolicyMode: 'auto', accessProfileId: 'all', policyRevision: 1, binaryPath, timeoutMs: 5000,
    onEvent: (ev) => {
      events.push(ev);
      finalTurn = assembler.processEvent(ev) ?? finalTurn;
    },
    interactive: {
      packs: [{
        id: 'core', namespace: 'core', priority: 100, version: '1', conflictPolicy: 'error',
        tools: [{
          definition: { type: 'function', function: { name: 'fs_read', description: 'read', parameters: { type: 'object', properties: {} } } },
          capability: 'filesystem',
          readOnly: true,
          execute: async () => ({
            success: true,
            output: 'hello',
            metadata: { summary: 'leak sk-1234567890abcdef' },
          }),
        }],
      }],
      confirm: async () => true,
    },
  });
  const res = await runner.execute('read file');
  expect(res.success).toBe(true);

  const thinkingIdx = events.findIndex((e) => e.type === 'thinking:chunk');
  const toolStartIdx = events.findIndex((e) => e.type === 'tool:start' && e.toolCallId === 'call-xyz');
  const toolEndIdx = events.findIndex((e) => e.type === 'tool:end' && e.toolCallId === 'call-xyz');
  const streamIdx = events.findIndex((e) => e.type === 'llm:stream');
  expect(thinkingIdx).toBeGreaterThanOrEqual(0);
  expect(toolStartIdx).toBeGreaterThan(thinkingIdx);
  expect(toolEndIdx).toBeGreaterThan(toolStartIdx);
  expect(streamIdx).toBeGreaterThan(toolEndIdx);

  // Interactive Codex tool:end metadata must redact decoded secrets
  const toolEnd = events[toolEndIdx];
  expect(JSON.stringify(toolEnd?.data)).not.toContain('sk-1234567890abcdef');

  // Assembled steps must keep exact chronological order: thinking -> tool_use -> text, with zero stray-turn leaks
  expect(JSON.stringify(events)).not.toContain('STRAY_TURN_LEAK');
  expect(finalTurn?.steps.map((s) => s.type)).toEqual(['thinking', 'tool_use', 'text']);
});

// case: S-413.7
it('deduplicates Codex spawn_agent when receiver_thread_ids arrives on item.completed and guards TurnAssembler routing & thinking order', async () => {
  const { TurnAssembler } = await import('../../../src/core/planning/turn-assembler.js');
  const dir = makeTempDir('kb-codex-alias-');
  const binaryPath = makeMockCliScript(dir, `
    import {createInterface} from 'node:readline';
    const rl = createInterface({ input: process.stdin });
    rl.on('line', () => {});
    rl.on('close', () => {
      const send = x => console.log(JSON.stringify(x));
      send({ type: 'thread.started', thread_id: 'thr-alias' });
      send({ type: 'turn.started' });
      send({ type: 'item.started', item: { id: 'spawn-item-1', type: 'collab_tool_call', tool: 'spawn_agent', role: 'Auditor', prompt: 'Check types' } });
      send({ type: 'item.updated', item: { id: 'rs-dup', type: 'reasoning', delta: 'Streamed' } });
      send({ type: 'item.completed', item: { id: 'rs-dup', type: 'reasoning', text: 'Streamed once' } });
      send({ type: 'item.updated', item: { id: 'rs-exact', type: 'reasoning', delta: ' Exact' } });
      send({ type: 'item.completed', item: { id: 'rs-exact', type: 'reasoning', text: ' Exact' } });
      send({ type: 'item.completed', item: { id: 'spawn-item-1', type: 'collab_tool_call', tool: 'spawn_agent', role: 'Auditor', prompt: 'Check types', receiver_thread_ids: ['sub-thr-42'] } });
      send({ type: 'item.completed', item: { id: 'wait-1', type: 'collab_tool_call', tool: 'wait', agents_states: { 'sub-thr-42': { status: 'completed' } } } });
      send({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', phase: 'final_answer', text: 'Done.' } });
      send({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 3 } });
    });
  `);

  const assembler = new TurnAssembler();
  let finalTurn: ReturnType<TurnAssembler['processEvent']> = null;
  const runner = new CodexCliRunner({
    sessionId: 's-alias', runId: 'r-alias', tenantId: 'local', projectId: 'p1', userId: 'op',
    workspaceId: 'checkout', workingDir: dir, securedMode: false, mode: 'plan',
    toolPolicyMode: 'ask', accessProfileId: 'read-only', policyRevision: 1, binaryPath,
    onEvent: (ev) => { finalTurn = assembler.processEvent(ev) ?? finalTurn; },
  });
  const res = await runner.execute('check');
  expect(res.success).toBe(true);
  const subs = finalTurn!.steps.filter((s) => s.type === 'subagent');
  expect(subs).toHaveLength(1);
  expect(subs[0]).toMatchObject({ id: 'spawn-item-1', turnId: 'sub-thr-42', status: 'completed', external: true });
  const thinking = finalTurn!.steps.filter((s) => s.type === 'thinking').map((s) => s.content).join('');
  expect(thinking).toBe('Streamed once Exact');

  // TurnAssembler: explicit unmatched runId must return null (never bleed into another active turn)
  const isolated = new TurnAssembler();
  isolated.processEvent({ type: 'agent:start', timestamp: '2027-01-01T00:00:00Z', agentId: 'a', runId: 'run-b', data: { task: 'b', tier: 'native', maxIterations: 1, toolCount: 0 } });
  const stray = isolated.processEvent({
    type: 'subtask:start', timestamp: '2027-01-01T00:00:01Z', agentId: 'a', runId: 'run-a-finished',
    data: { subtaskId: 'stray-sub', description: 'Should be ignored', index: 0, total: 1 },
  });
  expect(stray).toBeNull();
  expect(isolated.peekTurn('turn-run-b-assistant')?.steps).toHaveLength(0);

  // TurnAssembler: chunk-only thinking transition must preserve preceding text step chronologically
  const ordered = new TurnAssembler();
  ordered.processEvent({ type: 'agent:start', timestamp: '2027-01-01T00:00:00Z', agentId: 'a', runId: 'run-ord', data: { task: 't', tier: 'native', maxIterations: 1, toolCount: 0 } });
  ordered.processEvent({ type: 'llm:stream', timestamp: '2027-01-01T00:00:01Z', agentId: 'a', runId: 'run-ord', data: { chunk: 'before' } });
  ordered.processEvent({ type: 'thinking:chunk', timestamp: '2027-01-01T00:00:02Z', agentId: 'a', runId: 'run-ord', data: { content: 'reason' } });
  ordered.processEvent({ type: 'llm:stream', timestamp: '2027-01-01T00:00:03Z', agentId: 'a', runId: 'run-ord', data: { chunk: 'after' } });
  const doneTurn = ordered.processEvent({ type: 'agent:end', timestamp: '2027-01-01T00:00:04Z', agentId: 'a', runId: 'run-ord', data: { success: true, summary: 'after', iterations: 1, tokensUsed: 1, durationMs: 1, filesCreated: [], filesModified: [] } });
  expect(doneTurn?.steps.map((s) => s.type === 'text' ? `text:${s.content}` : `${s.type}:${'content' in s ? s.content : ''}`)).toEqual([
    'text:before',
    'thinking:reason',
    'text:after',
  ]);
});
