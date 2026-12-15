import { describe, expect, it } from 'vitest';
import { manifest } from '../../src/manifest.js';

describe('Agents Activity permissions', () => {
  // case: S-360.1
  it('requests publication and update without access to other publishers', () => {
    expect(manifest.permissions.platform?.activity).toEqual({ publish: true, update: true });
  });
});
