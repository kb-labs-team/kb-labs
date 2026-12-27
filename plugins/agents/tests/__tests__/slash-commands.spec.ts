import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginContextV3, RestInput } from '@kb-labs/sdk';
import { SLASH_COMMANDS, createSlashCommandRegistry, parseSlashCommand, resolveSlashCommand } from '../../src/shared/slash-commands.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { ContextHistory } from '../../src/core/planning/context-history.js';
import { proposeCompactionHandler, decideCompactionHandler } from '../../src/rest/handlers/session-context-handler.js';
import { RunManager } from '../../src/rest/run-manager.js';
import { executeCliSlashCommand } from '../../src/cli/slash-command-runner.js';
import { SessionControls } from '../../src/rest/session-controls.js';

const llmComplete = vi.hoisted(() =>
  vi.fn(async () => ({
    content: 'Reviewed summary',
    usage: { promptTokens: 10, completionTokens: 5 },
  })),
);

vi.mock('@kb-labs/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kb-labs/sdk')>()),
  useLLM: () => ({ complete: llmComplete }),
}));

const roots: string[] = [];
afterEach(async () => {
  llmComplete.mockClear();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('slash commands', () => {
  // case: S-364.35
  it('shares commands, parsing and extension descriptors without replacing built-ins', () => {
    expect(SLASH_COMMANDS.map(command => command.name)).toEqual([
      'compact', 'context', 'plan', 'execute', 'worktree', 'permissions', 'model', 'skills', 'branch', 'help',
    ]);
    const extension = { name: 'review', description: 'Review context', kind: 'client' as const, target: 'context' };
    expect(createSlashCommandRegistry([extension]).find(command => command.name === 'review')).toEqual(extension);
    expect(() => createSlashCommandRegistry([{ ...extension, name: 'compact' }])).toThrow();
    expect(() => createSlashCommandRegistry([{ ...extension, target: 'missing' }])).toThrow();
    expect(resolveSlashCommand('/review', createSlashCommandRegistry([extension]))).toEqual({ name: 'context', args: '' });
    expect(parseSlashCommand('/compact preserve paths\nand decisions')).toEqual({ name: 'compact', args: 'preserve paths\nand decisions' });
    expect(parseSlashCommand('read /compact')).toBeNull();
  });

  // case: S-364.36
  it('reviews guided compaction and rejects active sessions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-slash-')); roots.push(root);
    const manager = new SessionManager(root);
    const session = await manager.createSession({ mode: 'execute', task: 'test', agentId: 'agent' });
    await manager.createUserTurn(session.id, 'Remember the paths', 'run-one');
    const ctx = { cwd: root } as PluginContextV3;
    const input = (body: unknown, proposalId?: string) => ({
      params: { sessionId: session.id, proposalId }, body,
    }) as unknown as RestInput;
    expect(RunManager.reserveSession(root, session.id)).toBe(true);
    try {
      await expect(proposeCompactionHandler.execute(ctx, input({ instructions: 'Keep paths' }))).rejects.toThrow(/active|running|busy/i);
    } finally { RunManager.releaseSession(root, session.id); }
    await SessionControls.startRun(root, session.id, 'other-worker-run');
    try {
      await expect(proposeCompactionHandler.execute(ctx, input({}))).rejects.toThrow(/active|running|busy/i);
    } finally { await SessionControls.finishRun(root, session.id, 'other-worker-run'); }
    const proposal = await proposeCompactionHandler.execute(ctx, input({ instructions: 'Keep paths' }));
    expect(llmComplete).toHaveBeenCalledWith(
      expect.stringContaining('Keep paths'),
      expect.objectContaining({
        metadata: expect.objectContaining({ usageCategory: 'compaction', sessionId: session.id }),
      }),
    );
    expect((await ContextHistory.read(root, session.id)).summary).toBeUndefined();
    await decideCompactionHandler.execute(ctx, input({ apply: false }, proposal.proposalId));
    expect((await ContextHistory.read(root, session.id)).summary).toBeUndefined();
    const next = await proposeCompactionHandler.execute(ctx, input({}));
    await decideCompactionHandler.execute(ctx, input({ apply: true }, next.proposalId));
    expect((await ContextHistory.read(root, session.id)).summary?.text).toBe('Reviewed summary');
    expect(await manager.getTurns(session.id)).toHaveLength(1);
  });

  // case: S-364.36
  it('lets CLI users review and explicitly decide a compact proposal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-slash-')); roots.push(root);
    const manager = new SessionManager(root);
    const session = await manager.createSession({ mode: 'execute', task: 'test', agentId: 'agent' });
    await manager.createUserTurn(session.id, 'Remember paths', 'run-one');
    const result = await executeCliSlashCommand(root, '/compact keep paths', SLASH_COMMANDS, { sessionId: session.id });
    expect(result).toMatchObject({ summary: 'Reviewed summary', proposalId: expect.any(String) });
    expect((await ContextHistory.read(root, session.id)).summary).toBeUndefined();
    const proposalId = (result as { proposalId: string }).proposalId;
    await executeCliSlashCommand(root, '/compact', SLASH_COMMANDS, { sessionId: session.id, proposalId, decision: 'decline' });
    expect((await ContextHistory.read(root, session.id)).summary).toBeUndefined();
  });
});
