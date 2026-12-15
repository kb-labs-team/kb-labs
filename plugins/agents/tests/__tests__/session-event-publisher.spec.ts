import { describe, expect, it, vi } from 'vitest';
import { SessionEventPublisher } from '../../src/rest/session-event-publisher.js';
import type { AgentEvent } from '../../src/contracts/index.js';

describe('session event publishing', () => {
  // case: S-364.19
  it('queues the first text of each call immediately and batches subsequent text independently', async () => {
    vi.useFakeTimers();
    try {
      const saved: AgentEvent[] = [];
      const publisher = new SessionEventPublisher(async event => { saved.push(event); }, () => {});
      const base = { agentId: 'root', sessionId: 'session', timestamp: '2026-12-15T10:00:00Z' };
      const start = { ...base, type: 'llm:start', data: { tier: 'default', messageCount: 1 } } as AgentEvent;
      const stream = (chunk: string, agentId = 'root') =>
        publisher.publish({ ...base, agentId, type: 'llm:stream', data: { chunk } });
      publisher.publish(start);
      stream('');
      stream('First');
      await vi.advanceTimersByTimeAsync(0);
      expect(saved.map(event => event.type)).toEqual(['llm:start', 'llm:stream']);
      expect(saved[1]?.data).toMatchObject({ chunk: 'First' });
      stream(' second');
      stream(' third');
      await vi.advanceTimersByTimeAsync(49);
      expect(saved).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(saved[2]?.data).toMatchObject({ chunk: ' second third' });
      publisher.publish({ ...start, agentId: 'child', parentAgentId: 'root' });
      stream(' root buffered');
      publisher.publish({ ...base, agentId: 'child', parentAgentId: 'root', type: 'llm:stream', data: { chunk: 'Child' } });
      publisher.publish(start);
      stream('Next call');
      await vi.advanceTimersByTimeAsync(0);
      expect(saved.slice(3).map(event => [event.type, event.data])).toEqual([
        ['llm:start', start.data],
        ['llm:stream', { chunk: ' root buffered' }],
        ['llm:stream', { chunk: 'Child' }],
        ['llm:start', start.data],
        ['llm:stream', { chunk: 'Next call' }],
      ]);
      await publisher.drain();
    } finally {
      vi.useRealTimers();
    }
  });
  // case: S-364.19
  it('coalesces chunks, publishes them before the next event and drains before completion', async () => {
    const saved: AgentEvent[] = [];
    const publisher = new SessionEventPublisher(async event => { saved.push(event); }, () => {});
    const base = { agentId: 'agent', sessionId: 'session', timestamp: '2026-12-15T10:00:00Z' };
    publisher.publish({ ...base, type: 'llm:stream', data: { chunk: 'Hello' } });
    publisher.publish({ ...base, type: 'llm:stream', data: { chunk: ' world' } });
    publisher.publish({ ...base, type: 'llm:end', data: { content: 'Hello world' } } as AgentEvent);
    await publisher.drain();
    expect(saved.map(event => event.type)).toEqual(['llm:stream', 'llm:end']);
    expect(saved[0]?.data).toMatchObject({ chunk: 'Hello world' });
  });
});
