import { describe, expect, it, vi } from 'vitest';

vi.mock('@duckdb/node-api', () => {
  throw new Error('DuckDB native bindings were loaded during adapter discovery');
});

describe('DuckDB analytics adapter module loading', () => {
  // case: S-179.2
  it('creates an unconfigured adapter without loading native bindings', async () => {
    const { createAdapter } = await import('./index.js');

    expect(createAdapter()).toBeDefined();
  });
});
