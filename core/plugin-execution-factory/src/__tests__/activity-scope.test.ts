import { describe, expect, it } from 'vitest';
import { resolveActivityPermissions } from '../activity-scope.js';

describe('manifest Activity permissions', () => {
  it('grants only explicitly declared operations and validates source lists', () => {
    expect(resolveActivityPermissions({ read: true, publish: true, update: true })).toEqual({
      permissions: ['activity.read', 'activity.publish', 'activity.update'],
    });
    expect(resolveActivityPermissions({ read: { sources: ['publisher', '*'] } })).toEqual({
      permissions: ['activity.read'], readSources: ['publisher', '*'],
    });
    expect(resolveActivityPermissions({ read: { sources: ['publisher', 42] }, publish: 'true', update: 'false' }))
      .toEqual({ permissions: [] });
    expect(resolveActivityPermissions(true)).toEqual({ permissions: [] });
  });
});
