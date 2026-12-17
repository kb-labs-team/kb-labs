import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = vi.hoisted(() => ({ calls: [] as Array<{ name: string; input: Record<string, unknown> }> }));
vi.mock('@kb-labs/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useLLM: ({ tier }: { tier?: string }) => ({
      chatWithTools: tier === 'small' ? async () => ({
        content: '', usage: { promptTokens: 1, completionTokens: 1 },
        toolCalls: [{ id: 'risk', name: 'assess_tool_risk', input: { risk: 'low' } }],
      }) : async () => {
        const call = script.calls.shift();
        if (!call) { throw new Error('Unexpected model call'); }
        return { content: '', usage: { promptTokens: 1, completionTokens: 1 },
          toolCalls: [{ id: 'tool-' + script.calls.length, ...call }] };
      },
    }),
    useLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
    useAnalytics: () => undefined,
  };
});

import { WorktreeWorkspaceAdapter } from '@kb-labs/adapters-workspace-worktree';
import { SDKAgentRunner } from '../../src/core/core/runner.js';
import { createCoreToolPack } from '../../src/core/tools/core-tool-pack.js';
import { AgentSDK } from '../../src/sdk/index.js';
import { createToolRegistry } from '../../src/tools/index.js';
import { inspectWorkspaceDiff, materializeAgentWorkspace } from '../../src/workspace/agent-workspace.js';

const roots: string[] = [];
afterEach(() => {
  script.calls.length = 0;
  for (const root of roots.splice(0)) { rmSync(root, { recursive: true, force: true }); }
});

describe('isolated agent pilot', () => {
  // case: S-367.3
  it('reads, edits, observes a failing test, fixes it and reports the isolated diff', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-pilot-'));
    roots.push(root);
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    git('init');
    git('config', 'user.email', 'fixture@example.com');
    git('config', 'user.name', 'Fixture');
    writeFileSync(join(root, 'value.json'), '{"value":0}\n');
    writeFileSync(join(root, 'AGENTS.md'), 'Use the checkout for edits.\n');
    git('add', 'value.json', 'AGENTS.md');
    git('commit', '-m', 'fixture');
    const adapter = new WorktreeWorkspaceAdapter({
      workspace: { projectRoot: root }, initSubmodules: false, installDeps: false, toolDistPaths: [],
    });
    const workspace = await materializeAgentWorkspace(adapter, root, 'run-pilot');
    const command = 'node -e "require(\'node:assert\').strictEqual(require(\'./value.json\').value, 2)"';
    script.calls.push(
      { name: 'tool_search', input: { query: 'fs_replace' } },
      { name: 'fs_read', input: { path: 'value.json' } },
      { name: 'fs_replace', input: { path: 'value.json', match: '"value":0', replacement: '"value":1' } },
      { name: 'shell_exec', input: { command } },
      { name: 'fs_replace', input: { path: 'value.json', match: '"value":1', replacement: '"value":2' } },
      { name: 'shell_exec', input: { command } },
      { name: 'report', input: { answer: 'Updated and verified value.json', confidence: 1 } },
    );
    const filesRead = new Set<string>();
    const registry = createToolRegistry({ workingDir: workspace.rootPath, filesRead, filesReadHash: new Map() });
    const sdk = new AgentSDK().register(createCoreToolPack(registry));
    const events: Array<{ type: string; data: unknown }> = [];
    const runner = new SDKAgentRunner({
      workingDir: workspace.rootPath, maxIterations: 12, temperature: 0,
      toolPolicy: { mode: 'auto', confirm: async () => true },
      onEvent: event => { events.push(event); },
    }, sdk);
    const result = await runner.execute('Update value.json to 2 and verify with the test.');
    expect(result.success, JSON.stringify({ result, tools: events.filter(event => event.type === "tool:end") })).toBe(true);
    expect(script.calls).toHaveLength(0);
    expect(readFileSync(join(workspace.rootPath, 'value.json'), 'utf8')).toContain('"value":2');
    expect(readFileSync(join(root, 'value.json'), 'utf8')).toContain('"value":0');
    expect(git('status', '--porcelain', '--untracked-files=no')).toBe('');
    expect(await inspectWorkspaceDiff(workspace)).toMatchObject({
      baseCommit: git('rev-parse', 'HEAD'), changedFiles: ['value.json'], diff: expect.stringContaining('+{"value":2}'),
    });
    const toolResults = events.filter(event => event.type === 'tool:end');
    expect(toolResults).toContainEqual(expect.objectContaining({ data: expect.objectContaining({
      toolName: 'shell_exec', success: false, metadata: expect.objectContaining({ errorCode: 'NON_ZERO_EXIT', exitCode: 1 }),
      output: expect.stringMatching(/exit 1.*AssertionError/i),
    }) }));
  }, 30_000);
});
