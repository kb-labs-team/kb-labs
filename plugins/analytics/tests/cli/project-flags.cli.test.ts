import { describe, expect, it } from 'vitest';
import { eventsFlags, overviewFlags } from '../../src/cli/commands/project-flags.js';

describe('@kb-labs/analytics project-flags schema', () => {
  // audit: overviewFlags defines the boolean json flag defaulting to false
  it('exposes overviewFlags schema with default json=false', () => {
    expect(overviewFlags.schema.json).toEqual({
      type: 'boolean',
      description: 'Output JSON',
      default: false,
    });
  });

  // audit: eventsFlags defines filter, pagination, and json flags with bounded defaults
  it('exposes eventsFlags schema with expected filters and pagination defaults', () => {
    expect(eventsFlags.schema.type.type).toBe('string');
    expect(eventsFlags.schema.source.type).toBe('string');
    expect(eventsFlags.schema.actor.type).toBe('string');
    expect(eventsFlags.schema.from.type).toBe('string');
    expect(eventsFlags.schema.to.type).toBe('string');
    expect(eventsFlags.schema.limit).toMatchObject({ type: 'number', default: 100 });
    expect(eventsFlags.schema.offset).toMatchObject({ type: 'number', default: 0 });
    expect(eventsFlags.schema.json).toMatchObject({ type: 'boolean', default: false });
  });
});
