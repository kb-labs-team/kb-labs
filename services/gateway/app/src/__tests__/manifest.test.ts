import { describe, expect, it } from 'vitest';
import { manifest } from '../manifest';

describe('Gateway service manifest', () => {
  // case: S-348.7
  it('does not make the optional Workflow service a startup dependency', () => {
    expect(manifest.dependsOn).toEqual(['rest']);
  });
});
