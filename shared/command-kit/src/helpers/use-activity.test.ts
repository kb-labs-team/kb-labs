import { describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ activity: undefined as unknown }));
vi.mock('@kb-labs/plugin-contracts', () => ({ platformContext: { getStore: () => platform } }));

import { useActivity } from './use-activity.js';

describe('useActivity', () => {
  // case: S-359.1
  it('returns the scoped adapter without publishing on access', () => {
    const activity = { create: vi.fn(), update: vi.fn(), read: vi.fn() };
    platform.activity = activity;
    expect(useActivity()).toBe(activity);
    expect(activity.create).not.toHaveBeenCalled();
    platform.activity = undefined;
    expect(useActivity()).toBeUndefined();
  });
});
