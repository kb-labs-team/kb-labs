import { describe, expect, it } from 'vitest';
import { restrictAnalyticsReadPermissions } from '../permissions.js';

describe('analytics read caller grants', () => {
  // case: S-121.15
  it('requires separate payload access for declared raw events', () => {
    const declared = { platform: { analyticsRead: { types: ['allowed'], projectEvents: true, payload: true } } };
    expect(restrictAnalyticsReadPermissions(declared, ['analytics:read']).platform?.analyticsRead?.payload).toBeFalsy();
    expect(restrictAnalyticsReadPermissions(declared, ['analytics:read', 'analytics:payload'])).toEqual(declared);
    expect(restrictAnalyticsReadPermissions(declared, ['analytics:payload']).platform?.analyticsRead).toBeUndefined();
  });
  const declared = { platform: { analytics: true, analyticsRead: { types: ['llm.completion.completed'] } } };
  it('intersects the manifest with the caller grant without changing publication', () => {
    expect(restrictAnalyticsReadPermissions(declared, []).platform).toEqual({ analytics: true, analyticsRead: undefined });
    expect(restrictAnalyticsReadPermissions(declared, ['analytics:read'])).toEqual(declared);
    expect(restrictAnalyticsReadPermissions(declared, ['*'])).toEqual(declared);
    expect(restrictAnalyticsReadPermissions({ platform: { analytics: true } }, ['*']))
      .toEqual({ platform: { analytics: true } });
  });
});
