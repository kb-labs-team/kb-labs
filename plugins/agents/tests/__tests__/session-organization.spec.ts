import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { describeSession } from '../../src/rest/session-organization.js';
import { SessionControls } from '../../src/rest/session-controls.js';
import { buildRunTree } from '../../src/rest/run-tree.js';
import type { AgentEvent } from '../../src/contracts/index.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
describe('session organization', () => {
  // case: S-364.2
  // case: S-364.3
  it('persists organization and unread state within the project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-organization-'));
    roots.push(root);
    const manager = new SessionManager(root);
    const session = await manager.createSession({ mode: 'execute', task: 'hello', agentId: 'orchestrator' });
    await SessionControls.organize(root, session.id, { name: 'Renamed', pinned: true, archived: true });
    await SessionControls.startRun(root, session.id, 'run-a');
    await SessionControls.finishRun(root, session.id, 'run-a');
    const info = await manager.getSessionInfo(session.id);
    expect(info).not.toBeNull();
    if (!info) { throw new Error('Missing session'); }
    expect(await describeSession(root, info)).toMatchObject({ name: 'Renamed', pinned: true, archived: true, unread: true });
    await SessionControls.organize(root, session.id, { archived: false, unread: false });
    expect(await describeSession(root, info)).toMatchObject({ archived: false, unread: false });
    expect(await describeSession(root + '-other', info)).toMatchObject({ pinned: false, archived: false, unread: false });
  });

  // case: S-364.4
  it('places nested children under their parents with distinct terminal states', () => {
    const event = (type: AgentEvent['type'], agentId: string, parentAgentId?: string, success?: boolean) => ({
      type, agentId, parentAgentId, timestamp: '2026-12-15T00:00:00Z',
      data: type === 'agent:start' ? { task: agentId } : { success, summary: agentId },
    }) as AgentEvent;
    const tree = buildRunTree([
      event('agent:start', 'root'), event('agent:start', 'child', 'root'),
      event('agent:start', 'nested', 'child'), event('agent:end', 'nested', 'child', false),
      event('agent:end', 'child', 'root', true),
    ]);
    expect(tree[0]?.children[0]?.status).toBe('completed');
    expect(tree[0]?.children[0]?.children[0]?.status).toBe('failed');
  });
});
