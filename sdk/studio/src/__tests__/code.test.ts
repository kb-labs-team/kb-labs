import { describe, expect, it } from 'vitest';
import * as upstreamCode from '@kb-labs/studio-ui-kit/code';
import * as codeExports from '../code.js';

describe('@kb-labs/studio-sdk/code', () => {
  // case: S-506.1
  it('re-exports all symbols from @kb-labs/studio-ui-kit/code', () => {
    for (const key of Object.keys(upstreamCode)) {
      expect(codeExports).toHaveProperty(key);
    }
  });
});
