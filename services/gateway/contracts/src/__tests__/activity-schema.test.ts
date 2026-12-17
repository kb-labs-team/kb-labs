import { describe, expect, it } from 'vitest';
import { activityInputSchema } from '../activity-schema.js';

describe('Activity input descriptions', () => {
  // case: S-369.11
  it('exposes operator-only interactions to clients', () => {
    const schema = activityInputSchema('activity.interaction.open');
    expect(schema.properties.operatorOnly).toEqual({ type: 'boolean' });
    expect(schema.required).not.toContain('operatorOnly');
  });

  // case: S-369.11
  it('allows ordinary text and structured interaction answers', () => {
    const schema = activityInputSchema('activity.interaction.answer');
    expect(schema.required).toContain('answer');
    expect(schema.properties.answer).not.toHaveProperty('type');
  });
});
