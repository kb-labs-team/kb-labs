import { describe, expect, it } from 'vitest';
import { ActivityError } from './activity.js';
import { activityErrorEnvelope } from './activity-error-envelope.js';
import { toErrorEnvelope, validateErrorEnvelope } from './error-envelope/index.js';

describe('activity error envelope', () => {
  // case: S-353.4
  it('serializes the current version as a flat string detail', () => {
    const envelope = activityErrorEnvelope(new ActivityError('CONFLICT', 'Record changed.', 'Read current state.', { currentVersion: 3 }));
    expect(envelope).toMatchObject({ code: 'KB_ACTIVITY_CONFLICT', details: { currentVersion: '3' } });
    expect(validateErrorEnvelope(envelope)).toEqual([]);
    expect(toErrorEnvelope(envelope)).toMatchObject({ code: 'KB_ACTIVITY_CONFLICT', details: { currentVersion: '3' } });
  });
});
