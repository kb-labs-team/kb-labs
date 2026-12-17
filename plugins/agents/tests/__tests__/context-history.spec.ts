import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextHistory, estimateContext, shouldAutoCompact } from '../../src/core/planning/context-history.js';
import { summarizeUsage } from '../../src/rest/session-usage.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { branchHandler } from '../../src/rest/handlers/session-context-handler.js';
import type { PluginContextV3, RestInput } from '@kb-labs/sdk';
import type { Turn } from '../../src/contracts/index.js';

const roots: string[] = [];
async function project() {
  const root = await mkdtemp(join(tmpdir(), 'agent-context-'));
  roots.push(root);
  return root;
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
function turn(sequence: number, content: string): Turn {
  return {
    id: 'turn-' + sequence, sequence, type: 'user', status: 'completed',
    startedAt: '2026-12-15T00:00:00Z', completedAt: '2026-12-15T00:00:00Z',
    steps: [{ type: 'text', id: 'text', timestamp: '2026-12-15T00:00:00Z', role: 'user', content }],
    metadata: { agentId: 'user' },
  };
}
describe('context history', () => {
  // case: S-370.2
  it('does not compact the same prefix again and summarizes only new turns', async () => {
    const root = await project();
    const turns = Array.from({ length: 10 }, (_, index) => turn(index + 1, 'long '.repeat(100)));
    const proposal = await ContextHistory.propose(root, 'session-a', turns.slice(0, 6), '', async () => 'short summary');
    await ContextHistory.decide(root, 'session-a', proposal.proposalId, true, turns);
    const summary = (await ContextHistory.read(root, 'session-a')).summary;
    expect(shouldAutoCompact(turns, summary, { autoCompaction: true, threshold: 100 })).toBe(false);
    const next = await ContextHistory.propose(root, 'session-a', turns, '', async (tail, _instructions, previous) => {
      expect(tail[0]?.sequence).toBe(7);
      expect(previous?.text).toBe('short summary');
      return 'updated summary';
    });
    expect(next.throughSequence).toBe(10);
  });

  // case: S-370.3
  it('branches through the selected turn without modifying the source', async () => {
    const root = await project();
    const manager = new SessionManager(root);
    const source = await manager.createSession({ mode: 'execute', task: 'source', agentId: 'orchestrator' });
    await manager.storeTurnSnapshot(source.id, turn(1, 'first'));
    await manager.storeTurnSnapshot(source.id, turn(2, 'second'));
    const proposal = await ContextHistory.propose(root, source.id, [turn(1, 'first'), turn(2, 'second')], '', async () => 'summary');
    await ContextHistory.decide(root, source.id, proposal.proposalId, true, [turn(1, 'first'), turn(2, 'second')]);
    const ctx = { cwd: root } as PluginContextV3;
    const input = { params: { sessionId: source.id }, body: { turnId: 'turn-1' } } as unknown as RestInput;
    const result = await branchHandler.execute(ctx, input) as { session: { id: string; branchSource?: unknown } };
    expect(result.session.branchSource).toEqual({ sessionId: source.id, turnId: 'turn-1' });
    expect((await ContextHistory.read(root, result.session.id)).summary).toBeUndefined();
    await manager.createUserTurn(result.session.id, 'branch continuation', 'run-new');
    expect((await manager.getTurns(result.session.id)).map(item => item.id)).toEqual(['turn-1', 'turn-run-new-user']);
    expect((await manager.getTurns(source.id)).map(item => item.id)).toEqual(['turn-1', 'turn-2']);
  });
  // case: S-370.2
  it('keeps original history on decline and applies only a current proposal', async () => {
    const root = await project();
    const turns = [turn(1, 'long '.repeat(100)), turn(2, 'next')];
    const proposed = await ContextHistory.propose(root, 'session-a', turns, 'retain paths', async () => 'summary');
    expect((await ContextHistory.read(root, 'session-a')).summary).toBeUndefined();
    expect(await ContextHistory.decide(root, 'session-a', proposed.proposalId, false, turns)).toBe(false);
    const second = await ContextHistory.propose(root, 'session-a', turns, '', async () => 'summary');
    await expect(ContextHistory.decide(root, 'session-a', second.proposalId, true, [turn(1, 'changed'), turns[1]!])).rejects.toThrow();
    expect(await ContextHistory.decide(root, 'session-a', second.proposalId, true, turns)).toBe(true);
    expect((await ContextHistory.read(root, 'session-a')).summary?.text).toBe('summary');
    expect(turns[0]?.steps).toHaveLength(1);
  });

  // case: S-370.1
  // case: S-370.4
  it('keeps unknown provider usage distinct from zero and local estimates', () => {
    expect(estimateContext([turn(1, 'hello')]).totalTokens).toBeGreaterThan(0);
    const usage = summarizeUsage([
      { category: 'main', inputTokens: 10, outputTokens: 2, cachedTokens: null, costUsd: null },
      { category: 'child', inputTokens: 5, outputTokens: 1, cachedTokens: 0, costUsd: 0.1 },
    ]);
    expect(usage.categories.main.cachedTokens).toBeNull();
    expect(usage.totals).toMatchObject({ inputTokens: 15, outputTokens: 3, cachedTokens: null, costUsd: null });
  });
});
