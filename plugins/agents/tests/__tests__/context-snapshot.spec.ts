import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { estimateRequestContext, contextDelta, saveContextSnapshot, readContextReport } from '../../src/core/planning/context-snapshot.js';
import { ContextHistory } from '../../src/core/planning/context-history.js';
import type { Turn } from '../../src/contracts/index.js';
import type { ToolPack, PackedTool } from '../../src/contracts/index.js';
import { ToolManager } from '../../src/core/tools/tool-manager.js';
import { SystemPromptBuilder } from '../../src/core/prompt/system-prompt-builder.js';

describe('request context estimates', () => {
  // case: S-370.11
  it('attributes project sections even when runtime guidance is added to the system message', () => {
    const sections = [
      { kind: 'system' as const, name: 'Core instructions', text: 'core' },
      { kind: 'instructions' as const, name: 'AGENTS.md', text: 'project rules' },
      { kind: 'skills' as const, name: 'skills', text: 'skill rules' },
    ];
    const content = sections.map(section => section.text).join('\n\n') + '\n\nprogress guidance';
    const result = estimateRequestContext({ messages: [{ role: 'system', content }], tools: [], systemSections: sections });
    expect(result.sources.map(source => source.name)).toEqual(['Core instructions', 'AGENTS.md', 'skills', 'Runtime guidance']);
    expect(result.sources.reduce((sum, source) => sum + source.tokens, 0)).toBe(result.totalTokens);
  });

  // case: S-370.7
  it('attributes the actual assembled prompt including project instructions and skills', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'agent-prompt-'));
    try {
      await fs.writeFile(join(root, 'AGENTS.md'), 'Project instructions');
      const skillDir = join(root, '.agents', 'skills', 'sample');
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(join(skillDir, 'SKILL.md'), 'Skill instructions');
      const builder = new SystemPromptBuilder();
      const input = { workingDir: root, responseMode: 'auto' as const, isSubAgent: false, currentTask: '$sample' };
      const sections = await builder.buildWithSources(input);
      const prompt = sections.map(section => section.text).join('\n\n');
      expect(await builder.build(input)).toBe(prompt);
      const estimate = estimateRequestContext({ messages: [{ role: 'system', content: prompt }], tools: [], systemSections: sections });
      expect(estimate.sources).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'instructions', name: 'AGENTS.md' }),
        expect.objectContaining({ kind: 'skills', name: join('.agents', 'skills', 'sample', 'SKILL.md') }),
      ]));
      expect(JSON.stringify(estimate)).not.toContain('Skill instructions');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  // case: S-370.7
  it('separates prompt sections, definitions, results, files and chat without retaining content', () => {
    const sections = [
      { kind: 'system' as const, name: 'System', text: 'system rules' },
      { kind: 'instructions' as const, name: 'AGENTS.md', text: 'project rules' },
      { kind: 'skills' as const, name: 'skill', text: 'skill instructions' },
    ];
    const estimate = estimateRequestContext({
      systemSections: sections,
      messages: [
        { role: 'system', content: sections.map(s => s.text).join('\n\n') },
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: '', toolCalls: [
          { id: 'a', name: 'search', input: {} },
          { id: 'b', name: 'mcp__search', input: {} },
          { id: 'c', name: 'fs_read', input: { path: 'src/file.ts' } },
          { id: 'd', name: 'search', input: {} },
        ] },
        { role: 'tool', toolCallId: 'a', content: 'first result' },
        { role: 'tool', toolCallId: 'b', content: 'remote result' },
        { role: 'tool', toolCallId: 'c', content: 'file contents' },
        { role: 'tool', toolCallId: 'd', content: 'second result' },
      ],
      tools: [
        { name: 'search', description: 'search', inputSchema: {} },
        { name: 'mcp__search', description: 'remote', inputSchema: {} },
      ],
      mcpToolNames: new Set(['mcp__search']),
    });
    expect(estimate.sources.map(s => s.kind)).toEqual(expect.arrayContaining([
      'system', 'instructions', 'skills', 'tool_definition', 'mcp_definition', 'tool_result', 'mcp_result', 'file', 'chat',
    ]));
    expect(estimate.sources.filter(s => s.kind === 'tool_result' && s.name === 'search')).toHaveLength(2);
    expect(estimate.totalTokens).toBe(estimate.sources.reduce((n, s) => n + s.tokens, 0));
    expect(JSON.stringify(estimate)).not.toContain('file contents');
  });

  // case: S-370.7
  it('keeps signed changes including unchanged snapshots', () => {
    expect(contextDelta(10000, 20000)).toBe(10000);
    expect(contextDelta(20000, 10000)).toBe(-10000);
    expect(contextDelta(10000, 10000)).toBe(0);
    expect(contextDelta(undefined, 10000)).toBeNull();
  });

  // case: S-370.7
  it('accounts for tools discovered when an MCP pack initializes', async () => {
    const tools: PackedTool[] = [];
    const pack: ToolPack = {
      id: 'mcp:example', namespace: 'mcp.example', source: 'mcp', version: '1',
      priority: 1, conflictPolicy: 'namespace-prefix', tools,
      async initialize() {
        tools.push({
          definition: { type: 'function', function: { name: 'search', description: 'Search', parameters: { type: 'object', properties: {} } } },
          async execute() { return { success: true, output: 'result' }; },
        });
      },
    };
    const manager = new ToolManager();
    manager.register(pack);
    await manager.initializeAll();
    expect(manager.getTool('search')).toMatchObject({ source: 'mcp', packId: 'mcp:example' });
    expect((await manager.execute('search', {})).success).toBe(true);
  });

  // case: S-370.7
  it('persists metadata-only timelines, unknown cache and stale compaction state', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'agent-context-'));
    try {
      expect(await readContextReport(root, 'session')).toMatchObject({
        totalTokens: null, modelWindowTokens: null, cache: { status: 'unknown' }, timeline: [],
      });
      const base = { runId: 'run', modelWindowTokens: null, summaryThroughSequence: 0,
        cache: { status: 'unknown' as const }, timestamp: '2026-12-15T00:00:00Z' };
      await saveContextSnapshot(root, 'session', { ...base, id: 'one', iteration: 1, totalTokens: 20000,
        sources: [{ kind: 'tool_result', name: 'search', tokens: 12000 }, { kind: 'other', name: 'Tool call: thread_read', tokens: 0 }, { kind: 'chat', name: 'User', tokens: 8000 }] });
      await saveContextSnapshot(root, 'session', { ...base, id: 'two', runId: 'next-run', iteration: 1, totalTokens: 30000,
        sources: [{ kind: 'tool_result', name: 'search', tokens: 24000 }, { kind: 'chat', name: 'User', tokens: 6000 }] });
      await ContextHistory.copySummary(root, 'session', { text: 'summary', throughSequence: 2 });
      const report = await readContextReport(root, 'session');
      expect(report.snapshotStale).toBe(true);
      expect(report.timeline[0]?.sources).toContainEqual({ kind: 'tool_call', name: 'tool_call', tokens: 0 });
      expect(report.timeline.map(item => item.deltaTokens)).toEqual([null, 10000]);
      expect(report.totalTokens).toBe(30000);
      expect(JSON.stringify(report)).not.toContain('summary"');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  // case: S-370.2
  it('preserves the first pending proposal when requests race', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'agent-proposal-'));
    try {
      const turns: Turn[] = [{
        id: 'turn', sequence: 1, type: 'user', status: 'completed',
        startedAt: '2026-12-15T00:00:00Z', completedAt: '2026-12-15T00:00:00Z',
        steps: [{ id: 'text', type: 'text', role: 'user', timestamp: '2026-12-15T00:00:00Z', content: 'hello' }],
        metadata: { agentId: 'user' },
      }];
      const results = await Promise.allSettled([
        ContextHistory.propose(root, 'session', turns, '', async () => 'first'),
        ContextHistory.propose(root, 'session', turns, '', async () => 'second'),
      ]);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
      expect((await ContextHistory.read(root, 'session')).proposal).toBeDefined();
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
});

describe('definition accounting across requests', () => {
  // case: S-370.8
  it('counts definitions once per independent request and distinguishes calls', () => {
    const input = {
      messages: [{ role: 'assistant' as const, content: '', toolCalls: [{ id: 'a', name: 'search', input: {} }] }],
      tools: [{ name: 'search', description: 'search', inputSchema: {} }],
    };
    const first = estimateRequestContext(input);
    const second = estimateRequestContext(input);
    expect(second).toEqual(first);
    expect(second.sources.filter(s => s.kind === 'tool_definition')).toHaveLength(1);
    expect(second.sources.filter(s => s.kind === 'tool_call')).toHaveLength(1);
  });
});

describe('loaded tool definition accounting', () => {
  // case: S-370.9
  it('separates base, loaded and MCP definitions without counting any twice', () => {
    const tools = ['fs_read', 'selected_tool', 'mcp_search'].map(name => ({
      name, description: name, inputSchema: {},
    }));
    const estimate = estimateRequestContext({
      messages: [], tools, dynamicToolNames: new Set(['selected_tool', 'mcp_search']),
      mcpToolNames: new Set(['mcp_search']),
    });
    expect(estimate.sources.map(({ kind, name }) => [kind, name])).toEqual([
      ['base_tool_definition', 'fs_read'], ['dynamic_tool_definition', 'selected_tool'],
      ['mcp_definition', 'mcp_search'],
    ]);
    expect(estimate.totalTokens).toBe(estimate.sources.reduce((sum, source) => sum + source.tokens, 0));
  });
});

// case: S-367.9
it('keeps parent requirements in force when adding directory instructions', async () => {
  const prompt = await new SystemPromptBuilder().build({
    workingDir: '.', responseMode: 'auto', isSubAgent: false, currentTask: 'Update the nested record',
  });
  expect(prompt).toContain('compatible parent rules');
  expect(prompt).toContain('verify the result against all applicable instructions');
});

// case: S-370.58
it('uses the session manager directory for dotted CLI session history and snapshots', async () => {
  const {SessionManager} = await import('../../src/core/planning/session-manager.js');
  const root = await fs.mkdtemp(join(tmpdir(), 'agent-dotted-'));
  try {
    const manager = new SessionManager(root);
    const id = 'release.2';
    const dir = manager.getSessionDir(id);
    await ContextHistory.settings(root, id, {autoCompaction: true, threshold: 2000});
    await saveContextSnapshot(root, id, {id: 'one', runId: 'run', modelWindowTokens: null,
      summaryThroughSequence: 0, cache: {status: 'unknown'}, timestamp: '2026-12-15T00:00:00Z',
      iteration: 1, totalTokens: 71, sources: []});
    expect(await fs.readdir(dir)).toEqual(expect.arrayContaining(['context.json', 'context-snapshots.json']));
    expect((await readContextReport(root, id)).totalTokens).toBe(71);
    for (const bad of ['.', '..', 'a/b', 'a\\b', '', 'x'.repeat(201)]) {
      expect(() => manager.getSessionDir(bad)).toThrow('Invalid session ID');
      await expect(ContextHistory.read(root, bad)).rejects.toThrow('Invalid session ID');
      await expect(readContextReport(root, bad)).rejects.toThrow('Invalid session ID');
    }
  } finally {await fs.rm(root, {recursive: true, force: true});}
});
