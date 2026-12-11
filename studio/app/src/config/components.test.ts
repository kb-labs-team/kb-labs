import { describe, expect, it } from 'vitest';
import { studioComponentEnabled } from './components';

describe('installed Studio components', () => {
  it('keeps standalone development Studio unrestricted', () => {
    expect(studioComponentEnabled({}, 'workflow')).toBe(true);
  });

  it('enables only components selected by the installer', () => {
    expect(studioComponentEnabled({ KB_PLATFORM_COMPONENTS: '[]' }, 'workflow')).toBe(false);
    expect(studioComponentEnabled({ KB_PLATFORM_COMPONENTS: '["studio"]' }, 'workflow')).toBe(false);
    expect(studioComponentEnabled({ KB_PLATFORM_COMPONENTS: '["studio","workflow"]' }, 'workflow')).toBe(true);
  });

  it('does not expose optional components when runtime selection is malformed', () => {
    expect(studioComponentEnabled({ KB_PLATFORM_COMPONENTS: 'invalid' }, 'workflow')).toBe(false);
    expect(studioComponentEnabled({ KB_PLATFORM_COMPONENTS: '"workflow"' }, 'workflow')).toBe(false);
  });
});
