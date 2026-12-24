import { describe, expect, it, vi } from 'vitest';
import {
  ALL_RELEASE_ACTIVITY_EVENTS,
  emitReleaseActivity,
  RELEASE_ACTIVITY_EVENTS,
} from '../../src/infra/activity.js';

describe('release domain Activity events (S-408.4)', () => {
  it('exposes exactly the five high-level release lifecycle events', () => {
    expect(ALL_RELEASE_ACTIVITY_EVENTS).toEqual([
      'release.planned',
      'release.delivered',
      'release.promoted',
      'release.smoke.completed',
      'release.rolled_back',
    ]);
  });

  it('publishes events with references and requestKey when activity sink is present', async () => {
    const publishEvent = vi.fn(async () => ({ id: 'evt-1', duplicate: false, receivedAt: '2026-12-24T00:00:00.000Z' }));
    const res = await emitReleaseActivity(
      RELEASE_ACTIVITY_EVENTS.PLANNED,
      'Planned release train platform-2.122.0-abc1234',
      {
        activity: { publishEvent },
        requestKey: 'plan-key-1',
        references: [{ kind: 'version', id: '2.122.0', label: '2.122.0' }],
      },
    );

    expect(res).toEqual({ emitted: true, type: 'release.planned' });
    expect(publishEvent).toHaveBeenCalledTimes(1);
    expect(publishEvent).toHaveBeenCalledWith({
      type: 'release.planned',
      summary: 'Planned release train platform-2.122.0-abc1234',
      requestKey: 'plan-key-1',
      references: [{ kind: 'version', id: '2.122.0', label: '2.122.0' }],
    });
  });

  it('never throws when activity adapter rejects and logs a warning instead', async () => {
    const publishEvent = vi.fn(async () => {
      throw new Error('activity bus offline');
    });
    const warn = vi.fn();

    const res = await emitReleaseActivity(
      RELEASE_ACTIVITY_EVENTS.DELIVERED,
      'Delivered release 2.122.0',
      {
        activity: { publishEvent },
        logger: { warn },
      },
    );

    expect(res.emitted).toBe(false);
    expect(res.type).toBe('release.delivered');
    expect(res.reason).toContain('activity bus offline');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('degrades cleanly when activity adapter is absent in standalone CLI execution', async () => {
    const res = await emitReleaseActivity(
      RELEASE_ACTIVITY_EVENTS.ROLLED_BACK,
      'Rolled back release 2.122.0',
    );
    expect(res.emitted).toBe(false);
    expect(res.type).toBe('release.rolled_back');
    expect(res.reason).toBe('activity-unavailable');
  });
});
