import { describe, expect, it } from 'vitest';
import * as upstreamCanvas from '@kb-labs/studio-ui-kit/canvas';
import * as canvasExports from '../canvas.js';

describe('@kb-labs/studio-sdk/canvas', () => {
  it('re-exports all symbols from @kb-labs/studio-ui-kit/canvas', () => {
    const exportedKeys = Object.keys(canvasExports).sort();
    const upstreamKeys = Object.keys(upstreamCanvas).sort();
    expect(exportedKeys.length).toBeGreaterThan(0);
    expect(exportedKeys).toEqual(upstreamKeys);
  });
});
