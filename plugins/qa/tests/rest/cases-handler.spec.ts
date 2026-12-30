import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import casesHandler from '../../src/rest/handlers/cases-handler.js';
import { buildRestTestContext, createRestTestRepo } from './rest-test-helper.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {rmSync(dir, { recursive: true, force: true });}
});

describe('cases-handler', () => {
  it('serves paginated product cases and switches to unmapped surfaces when kind=unmapped', async () => {
    const cwd = createRestTestRepo(tempDirs);
    const ctx = buildRestTestContext({ cwd });

    const casesRes = await casesHandler.execute(ctx, {
      query: { scope: 'release', slice: 'all', offset: '0', limit: '20' },
    });
    expect(casesRes.schema).toBe('kb.qa-cases-list/v2');
    expect(casesRes.total).toBe(1);

    const unmappedRes = await casesHandler.execute(ctx, {
      query: { kind: 'unmapped', offset: '0', limit: '20' },
    });
    expect(unmappedRes.schema).toBe('kb.qa-unmapped-list/v2');
    expect(unmappedRes.items.some((s) => s.id === 'cli:kb demo unmapped')).toBe(true);
  });
});
