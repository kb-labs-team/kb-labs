import { describe, expect, it } from 'vitest';
import { isReservedPreviewPort } from './ports.js';

describe('isReservedPreviewPort', () => {
  // audit: F-PL-03
  it('blocks internal platform and database ports while allowing ordinary dev ports', () => {
    for (const port of [5050, 5070, 7777, 7778, 7779, 6379, 9229, 5432, 27017, 6333]) {
      expect(isReservedPreviewPort(port)).toBe(true);
    }
    expect(isReservedPreviewPort(3000)).toBe(false);
    expect(isReservedPreviewPort(5173)).toBe(false);
    expect(isReservedPreviewPort(8080)).toBe(false);
  });
});
