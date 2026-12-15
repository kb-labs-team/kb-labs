import { describe, expect, it } from 'vitest';
import { resolveAnalyticsReadTypes } from '../analytics-read-scope.js';

describe('manifest analytics read permission', () => {
  it('requires an explicit nonempty list of event types', () => {
    expect(resolveAnalyticsReadTypes({ types: ['llm.completion.completed', 'llm.stream.completed'] }))
      .toEqual(['llm.completion.completed', 'llm.stream.completed']);
    for (const value of [true, false, undefined, { types: [] }, { types: ['valid', 42] }, { types: ['*'] }, { types: [' '] }]) {
      expect(resolveAnalyticsReadTypes(value)).toBeUndefined();
    }
  });
});
