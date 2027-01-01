import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SystemPromptBuilder, loadProjectInstructions, clearSystemPromptCache } from '../../src/core/prompt/system-prompt-builder';
import type { SystemPromptInput } from '../../src/core/prompt/system-prompt-builder';
import * as fs from 'node:fs';

vi.mock('node:fs');

function makeInput(overrides: Partial<SystemPromptInput> = {}): SystemPromptInput {
  return {
    workingDir: '/tmp/test',
    responseMode: 'auto',
    isSubAgent: false,
    ...overrides,
  };
}

describe('SystemPromptBuilder', () => {
  const builder = new SystemPromptBuilder();

  // Clear cache between tests to avoid stale static prompt
  beforeEach(() => clearSystemPromptCache());

  // case: S-370.114
  it('guides targeted exploration and grouped edits without assuming a project or specific grant', async () => {
    const sections = await builder.buildWithSources(makeInput());
    const core = sections.find(s => s.name === 'Core instructions')!.text;
    expect(core).toContain('specific question');
    expect(core).toContain('additionalFiles');
    expect(core).toContain('additionalReplacements');
    expect(core).toContain('within the tool');
    expect(core).not.toMatch(/\.kb\/plugins|npm install|scaffold|review-queue/);
  });

  // case: S-370.115
  it('distinguishes replacing whole files from retrying a failed check', async () => {
    const core = (await builder.buildWithSources(makeInput()))[0]!.text;
    expect(core).toContain('companion tests');
    expect(core).toContain('reported location');
    expect(core).toContain('unchanged inputs');
  });

  // case: S-370.101
  it('distinguishes independent reads from dependent checks and approvals', async () => {
    const prompt = await builder.build(makeInput());
    expect(prompt).toContain('matching project skill before broad exploration');
    expect(prompt).toContain('independent reads with known inputs together');
    expect(prompt).toContain('use their results to choose any dependent checks');
    expect(prompt).toContain('Do not mix reads with writes or approvals');
  });

  // case: S-374.14
  it('only recommends active project tools and keeps the static prefix independent of selection', async () => {
    const sections = await builder.buildWithSources(makeInput({
      projectReadTools: ['project_preview'],
    }));
    const plain = await builder.buildWithSources(makeInput());
    expect(sections[0]).toEqual(plain[0]);
    expect(sections.map(s => s.text).join(' ')).toContain('project_preview');
    expect(sections.map(s => s.text).join(' ')).not.toContain('Preview the requested project output.');
    expect(plain.map(s => s.text).join(' ')).not.toContain('project_preview');
  });

  // case: S-370.92
  it('builds a prompt containing core rules', async () => {
    const prompt = await builder.build(makeInput());
    expect(prompt).toContain('Core rules');
    expect(prompt).not.toContain('NEVER answer from memory');
    expect(prompt).toContain('use its history, corrections and summaries');
    expect(prompt).toContain('For claims about project state, check files or tools');
  });

  // case: S-472.1
  it('includes delegation section for main agents', async () => {
    const prompt = await builder.build(makeInput({ isSubAgent: false }));
    expect(prompt).toContain('Delegate only when');
    expect(prompt).toContain('Delegation');
  });

  // case: S-472.2
  it('encourages efficient evidence gathering while retaining verification', async () => {
    const prompt = await builder.build(makeInput());
    expect(prompt).toContain('independent reads with known inputs together');
    expect(prompt).toContain('Reuse current evidence');
    expect(prompt).toContain('Verify relevant changes');
  });

  // case: S-472.10
  it('distinguishes defaults from observed project state', async () => {
    const prompt = await builder.build(makeInput());
    expect(prompt).toContain('For general advice, a relevant guide can suffice');
    expect(prompt).toContain('For claims about project state, check files or tools');
  });

  it('excludes delegation section for sub-agents', async () => {
    const prompt = await builder.build(makeInput({ isSubAgent: true }));
    expect(prompt).not.toContain('# Delegation');
    expect(prompt).toContain('completed, blocked, or failed');
  });

  it('includes session continuity note when session present', async () => {
    const prompt = await builder.build(makeInput({
      sessionId: 'sess-1',
      sessionRootDir: '/tmp',
    }));
    expect(prompt).toContain('Session continuity');
  });

  it('includes workspace section when discovery present', async () => {
    const prompt = await builder.build(makeInput({
      workspaceDiscovery: {
        rootDir: '/project',
        repos: [
          { name: 'core', path: '/project/packages/core', reasons: ['tsconfig'], packages: [], dirs: [] },
          { name: 'cli', path: '/project/packages/cli', reasons: ['package.json'], packages: [], dirs: [] },
        ],
      },
    }));
    expect(prompt).toContain('Workspace');
    expect(prompt).toContain('packages/core');
  });

  it('does not include workspace section when no repos', async () => {
    const prompt = await builder.build(makeInput({
      workspaceDiscovery: { rootDir: '/project', repos: [] },
    }));
    expect(prompt).not.toContain('Workspace (');
  });

  it('includes memory context when memory provided', async () => {
    const memory = {
      getContext: vi.fn().mockResolvedValue('some memory context'),
      getRecent: vi.fn().mockResolvedValue([]),
      add: vi.fn(),
    } as any;

    const prompt = await builder.build(makeInput({ memory }));
    expect(prompt).toContain('Memory Context');
    expect(prompt).toContain('some memory context');
  });

  it('static prompt is cached between builds', async () => {
    const prompt1 = await builder.build(makeInput());
    const prompt2 = await builder.build(makeInput());
    // Both should contain same static core
    expect(prompt1).toContain('Core rules');
    expect(prompt2).toContain('Core rules');
  });
});

describe('loadProjectInstructions', () => {
  it('returns null when no instruction files exist', () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    expect(loadProjectInstructions('/tmp')).toBeNull();
  });

  it('returns content of first found instruction file', () => {
    vi.mocked(fs.existsSync).mockImplementation((p) =>
      String(p).endsWith('AGENT.md')
    );
    vi.mocked(fs.readFileSync).mockReturnValue('# Agent instructions');

    expect(loadProjectInstructions('/tmp')).toBe('# Agent instructions');
  });

  it('skips empty files', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValueOnce('   ').mockReturnValueOnce('real content');

    expect(loadProjectInstructions('/tmp')).toBe('real content');
  });
});
