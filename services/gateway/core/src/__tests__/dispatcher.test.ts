import { describe, it, expect, beforeEach, vi } from 'vitest';
import { HostCallDispatcher } from '../dispatcher.js';
import type { IAgentSocket } from '../dispatcher.js';
import { AdapterCredentialsMissingError, ErrorEnvelopeError, toErrorEnvelope } from '@kb-labs/core-platform';
import { serialize } from '@kb-labs/core-platform/serializable';

function makeMockSocket(): { socket: IAgentSocket; sent: unknown[] } {
  const sent: unknown[] = [];
  const socket: IAgentSocket = {
    send: vi.fn((data: string) => { sent.push(JSON.parse(data)); }),
  };
  return { socket, sent };
}

describe('HostCallDispatcher', () => {
  let dispatcher: HostCallDispatcher;

  beforeEach(() => {
    dispatcher = new HostCallDispatcher();
  });

  describe('registerConnection / connectedCount / firstHost', () => {
    it('counts zero initially', () => {
      expect(dispatcher.connectedCount('ns-1')).toBe(0);
    });

    it('increments count after register', () => {
      const { socket } = makeMockSocket();
      dispatcher.registerConnection('host-a', 'ns-1', socket);
      expect(dispatcher.connectedCount('ns-1')).toBe(1);
    });

    it('returns first hostId', () => {
      const { socket } = makeMockSocket();
      dispatcher.registerConnection('host-a', 'ns-1', socket);
      expect(dispatcher.firstHost('ns-1')).toBe('host-a');
    });

    it('returns undefined firstHost when namespace empty', () => {
      expect(dispatcher.firstHost('ns-unknown')).toBeUndefined();
    });

    it('namespaces are isolated', () => {
      const { socket } = makeMockSocket();
      dispatcher.registerConnection('host-a', 'ns-1', socket);
      expect(dispatcher.connectedCount('ns-2')).toBe(0);
      expect(dispatcher.firstHost('ns-2')).toBeUndefined();
    });
  });

  describe('removeConnection', () => {
    it('decrements count after remove', () => {
      const { socket } = makeMockSocket();
      dispatcher.registerConnection('host-a', 'ns-1', socket);
      dispatcher.removeConnection('host-a', 'ns-1');
      expect(dispatcher.connectedCount('ns-1')).toBe(0);
    });

    it('removeConnection on unknown host is a no-op', () => {
      expect(() => dispatcher.removeConnection('ghost', 'ns-1')).not.toThrow();
    });

    it('preserves administrative draining state across disconnect until explicitly cleared', () => {
      const { socket } = makeMockSocket();
      dispatcher.registerConnection('host-a', 'ns-1', socket, ['execution']);
      dispatcher.setDraining('host-a', 'ns-1', true);

      dispatcher.removeConnection('host-a', 'ns-1');
      expect(dispatcher.isDraining('host-a', 'ns-1')).toBe(true);

      // Reconnecting must NOT silently clear draining
      dispatcher.registerConnection('host-a', 'ns-1', makeMockSocket().socket, ['execution']);
      expect(dispatcher.isDraining('host-a', 'ns-1')).toBe(true);
      expect(dispatcher.firstHost('ns-1')).toBeUndefined();

      dispatcher.setDraining('host-a', 'ns-1', false);
      expect(dispatcher.isDraining('host-a', 'ns-1')).toBe(false);
      expect(dispatcher.firstHost('ns-1')).toBe('host-a');
    });

    // case: S-383.5
    it('disconnectHost closes the active socket, removes routing metadata, and clears draining state', () => {
      const close = vi.fn();
      const socket: IAgentSocket = { send: vi.fn(), close };
      dispatcher.registerConnection('host-a', 'ns-1', socket, ['execution']);
      dispatcher.setDraining('host-a', 'ns-1', true);

      expect(dispatcher.disconnectHost('host-a', 'ns-1', 1008, 'Host deregistered')).toBe(true);
      expect(close).toHaveBeenCalledWith(1008, 'Host deregistered');
      expect(dispatcher.connectedCount('ns-1')).toBe(0);
      expect(dispatcher.isDraining('host-a', 'ns-1')).toBe(false);
      expect(dispatcher.disconnectHost('host-a', 'ns-1')).toBe(false);
    });
  });

  describe('call', () => {
    it('sends a call message over the socket', async () => {
      const { socket, sent } = makeMockSocket();
      dispatcher.registerConnection('host-a', 'ns-1', socket);

      const callPromise = dispatcher.call('ns-1', 'host-a', 'filesystem', 'readFile', ['/tmp/f.txt']);

      expect(sent).toHaveLength(1);
      const msg = sent[0] as Record<string, unknown>;
      expect(msg['type']).toBe('call');
      expect(msg['adapter']).toBe('filesystem');
      expect(msg['method']).toBe('readFile');
      expect(msg['args']).toEqual(['/tmp/f.txt']);
      expect(typeof msg['requestId']).toBe('string');

      // Resolve the call so the promise doesn't hang
      const requestId = msg['requestId'] as string;
      dispatcher.handleInbound({ type: 'chunk', requestId, data: 'file-contents' });
      dispatcher.handleInbound({ type: 'result', requestId });

      const result = await callPromise;
      expect(result).toBe('file-contents');
    });

    it('rejects immediately if host is not connected', async () => {
      await expect(
        dispatcher.call('ns-1', 'missing-host', 'filesystem', 'readFile', []),
      ).rejects.toThrow('Host not connected: missing-host');
    });

    it('resolves with single chunk data on result', async () => {
      const { socket, sent } = makeMockSocket();
      dispatcher.registerConnection('host-a', 'ns-1', socket);

      const callPromise = dispatcher.call('ns-1', 'host-a', 'filesystem', 'listDir', ['/tmp']);
      const requestId = (sent[0] as Record<string, unknown>)['requestId'] as string;

      dispatcher.handleInbound({ type: 'chunk', requestId, data: ['a.ts', 'b.ts'] });
      dispatcher.handleInbound({ type: 'result', requestId });

      expect(await callPromise).toEqual(['a.ts', 'b.ts']);
    });

    it('resolves with all chunks as array when multiple chunks arrive', async () => {
      const { socket, sent } = makeMockSocket();
      dispatcher.registerConnection('host-a', 'ns-1', socket);

      const callPromise = dispatcher.call('ns-1', 'host-a', 'filesystem', 'stream', []);
      const requestId = (sent[0] as Record<string, unknown>)['requestId'] as string;

      dispatcher.handleInbound({ type: 'chunk', requestId, data: 'chunk-0' });
      dispatcher.handleInbound({ type: 'chunk', requestId, data: 'chunk-1' });
      dispatcher.handleInbound({ type: 'result', requestId });

      expect(await callPromise).toEqual(['chunk-0', 'chunk-1']);
    });

    it('resolves with undefined when result arrives with no chunks', async () => {
      const { socket, sent } = makeMockSocket();
      dispatcher.registerConnection('host-a', 'ns-1', socket);

      const callPromise = dispatcher.call('ns-1', 'host-a', 'filesystem', 'writeFile', []);
      const requestId = (sent[0] as Record<string, unknown>)['requestId'] as string;

      dispatcher.handleInbound({ type: 'result', requestId });

      expect(await callPromise).toBeUndefined();
    });

    it('rejects on error message with error.message', async () => {
      const { socket, sent } = makeMockSocket();
      dispatcher.registerConnection('host-a', 'ns-1', socket);

      const callPromise = dispatcher.call('ns-1', 'host-a', 'filesystem', 'readFile', []);
      const requestId = (sent[0] as Record<string, unknown>)['requestId'] as string;

      dispatcher.handleInbound({ type: 'error', requestId, error: serialize(new Error('File not found')) });

      await expect(callPromise).rejects.toThrow('File not found');
    });

    it('rejects on error message with plain string error', async () => {
      const { socket, sent } = makeMockSocket();
      dispatcher.registerConnection('host-a', 'ns-1', socket);

      const callPromise = dispatcher.call('ns-1', 'host-a', 'filesystem', 'readFile', []);
      const requestId = (sent[0] as Record<string, unknown>)['requestId'] as string;

      dispatcher.handleInbound({ type: 'error', requestId, error: 'something broke' });

      await expect(callPromise).rejects.toThrow('something broke');
    });

    it('preserves a typed error envelope and its correlation ID', async () => {
      const { socket, sent } = makeMockSocket();
      dispatcher.registerConnection('host-1', 'ns-1', socket);
      const callPromise = dispatcher.call('ns-1', 'host-1', 'filesystem', 'read', []);
      const requestId = (sent[0] as { requestId: string }).requestId;
      const envelope = toErrorEnvelope(new AdapterCredentialsMissingError('llm', 'OPENAI_API_KEY', 'platform.adapters.llm.apiKey'), {
        correlationId: 'execution-correlation',
      });

      dispatcher.handleInbound({ type: 'error', requestId, error: envelope });

      await expect(callPromise).rejects.toMatchObject({
        envelope,
      } satisfies Pick<ErrorEnvelopeError, 'envelope'>);
    });

    it('restores a serialized handler error with its stack for the execution boundary', async () => {
      const { socket, sent } = makeMockSocket();
      dispatcher.registerConnection('host-1', 'ns-1', socket);
      const callPromise = dispatcher.call('ns-1', 'host-1', 'filesystem', 'read', []);
      const requestId = (sent[0] as { requestId: string }).requestId;
      const failure = new Error('handler failure');
      failure.stack = 'Error: handler failure\n    at handler';

      dispatcher.handleInbound({ type: 'error', requestId, error: serialize(failure) });

      await expect(callPromise).rejects.toMatchObject({ message: 'handler failure', stack: failure.stack });
    });
  });

  describe('handleInbound', () => {
    it('ignores messages with no requestId', () => {
      expect(() => dispatcher.handleInbound({ type: 'chunk' })).not.toThrow();
    });

    it('ignores messages for unknown requestId', () => {
      expect(() =>
        dispatcher.handleInbound({ type: 'result', requestId: 'nonexistent' }),
      ).not.toThrow();
    });

    it('cleans up pending map after resolve', async () => {
      const { socket, sent } = makeMockSocket();
      dispatcher.registerConnection('host-a', 'ns-1', socket);

      const callPromise = dispatcher.call('ns-1', 'host-a', 'filesystem', 'readFile', []);
      const requestId = (sent[0] as Record<string, unknown>)['requestId'] as string;

      dispatcher.handleInbound({ type: 'chunk', requestId, data: 'ok' });
      dispatcher.handleInbound({ type: 'result', requestId });
      await callPromise;

      // Second result for the same requestId should be a no-op
      expect(() =>
        dispatcher.handleInbound({ type: 'result', requestId }),
      ).not.toThrow();
    });
  });

  describe('firstHostForProject (R2-H7)', () => {
    it('routes to the matching project-scoped host', () => {
      const { socket: sA } = makeMockSocket();
      const { socket: sB } = makeMockSocket();
      dispatcher.registerConnection('host-a', 'ns-1', sA, ['execution'], {
        projectId: 'project-alpha',
      });
      dispatcher.registerConnection('host-b', 'ns-1', sB, ['execution'], {
        projectId: 'project-beta',
      });

      expect(dispatcher.firstHostForProject('ns-1', 'project-alpha', 'execution')).toEqual({
        ok: true,
        hostId: 'host-a',
      });
      expect(dispatcher.firstHostForProject('ns-1', 'project-beta', 'execution')).toEqual({
        ok: true,
        hostId: 'host-b',
      });
    });

    it('fails closed with no_project_host when any host declares a projectId and none matches (never leaks across projects)', () => {
      const { socket: sUnscoped } = makeMockSocket();
      const { socket: sBeta } = makeMockSocket();
      dispatcher.registerConnection('host-unscoped', 'ns-1', sUnscoped, ['execution']);
      dispatcher.registerConnection('host-beta', 'ns-1', sBeta, ['execution'], {
        projectId: 'project-beta',
      });

      expect(dispatcher.firstHostForProject('ns-1', 'project-alpha', 'execution')).toEqual({
        ok: false,
        reason: 'no_project_host',
      });
      expect(dispatcher.firstHostForProject('ns-1', 'project-gamma', 'execution')).toEqual({
        ok: false,
        reason: 'no_project_host',
      });
      expect(dispatcher.firstHostForProject('ns-1', 'project-beta', 'execution')).toEqual({
        ok: true,
        hostId: 'host-beta',
      });
    });

    it('falls back to an unscoped host only when no connected host with the capability declares a projectId', () => {
      const { socket: sUnscoped } = makeMockSocket();
      dispatcher.registerConnection('host-shared', 'ns-1', sUnscoped, ['execution']);

      expect(dispatcher.firstHostForProject('ns-1', 'project-alpha', 'execution')).toEqual({
        ok: true,
        hostId: 'host-shared',
      });
    });

    it('returns no_project_host when project host disconnects or capability is missing', () => {
      const { socket } = makeMockSocket();
      dispatcher.registerConnection('host-a', 'ns-1', socket, ['execution'], {
        projectId: 'project-alpha',
      });
      expect(dispatcher.firstHostForProject('ns-1', 'project-alpha', 'filesystem')).toEqual({
        ok: false,
        reason: 'no_project_host',
      });
      dispatcher.removeConnection('host-a', 'ns-1');
      expect(dispatcher.firstHostForProject('ns-1', 'project-alpha', 'execution')).toEqual({
        ok: false,
        reason: 'no_project_host',
      });
    });

    it('R3-H4: matches multi-project projectIds hosts and fails closed when 2+ unscoped hosts are connected', () => {
      const { socket: sMulti } = makeMockSocket();
      dispatcher.registerConnection('host-multi', 'ns-1', sMulti, ['execution'], {
        projectId: 'project-alpha',
        projectIds: ['project-beta', 'project-gamma'],
      });
      expect(dispatcher.firstHostForProject('ns-1', 'project-alpha', 'execution')).toEqual({
        ok: true,
        hostId: 'host-multi',
      });
      expect(dispatcher.firstHostForProject('ns-1', 'project-beta', 'execution')).toEqual({
        ok: true,
        hostId: 'host-multi',
      });
      expect(dispatcher.firstHostForProject('ns-1', 'project-delta', 'execution')).toEqual({
        ok: false,
        reason: 'no_project_host',
      });

      const d2 = new HostCallDispatcher();
      const { socket: s1 } = makeMockSocket();
      const { socket: s2 } = makeMockSocket();
      d2.registerConnection('unscoped-1', 'ns-2', s1, ['execution']);
      expect(d2.firstHostForProject('ns-2', 'project-alpha', 'execution')).toEqual({
        ok: true,
        hostId: 'unscoped-1',
      });
      d2.registerConnection('unscoped-2', 'ns-2', s2, ['execution']);
      expect(d2.firstHostForProject('ns-2', 'project-alpha', 'execution')).toEqual({
        ok: false,
        reason: 'no_project_host',
      });
    });

    it('R4-H1: fails closed on unscoped host when requireExplicitProjectMatch is true', () => {
      const { socket: sUnscoped } = makeMockSocket();
      dispatcher.registerConnection('host-unscoped', 'ns-explicit', sUnscoped, ['execution']);

      // Legacy fallback still works when requireExplicitProjectMatch is false/omitted
      expect(dispatcher.firstHostForProject('ns-explicit', 'project-alpha', 'execution')).toEqual({
        ok: true,
        hostId: 'host-unscoped',
      });

      // Secured mode rejects unscoped hosts even when only one host is connected
      expect(
        dispatcher.firstHostForProject('ns-explicit', 'project-alpha', 'execution', {
          requireExplicitProjectMatch: true,
        }),
      ).toEqual({
        ok: false,
        reason: 'no_project_host',
      });

      const { socket: sScoped } = makeMockSocket();
      dispatcher.registerConnection('host-alpha', 'ns-explicit', sScoped, ['execution'], {
        projectIds: ['project-alpha'],
      });
      expect(
        dispatcher.firstHostForProject('ns-explicit', 'project-alpha', 'execution', {
          requireExplicitProjectMatch: true,
        }),
      ).toEqual({
        ok: true,
        hostId: 'host-alpha',
      });
      expect(
        dispatcher.firstHostForProject('ns-explicit', 'project-beta', 'execution', {
          requireExplicitProjectMatch: true,
        }),
      ).toEqual({
        ok: false,
        reason: 'no_project_host',
      });
    });
  });
});
