import { describe, expect, it } from 'vitest';
import { uiKitCatalog } from '../catalog.js';

describe('@kb-labs/studio-sdk/catalog', () => {
  it('re-exports a non-null uiKitCatalog object', () => {
    expect(uiKitCatalog).toBeDefined();
    expect(typeof uiKitCatalog).toBe('object');
    expect(uiKitCatalog).not.toBeNull();
  });
});
