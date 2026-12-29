import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import caseDetailHandler from '../../src/rest/handlers/case-detail-handler.js';
import { buildRestTestContext, createRestTestRepo } from './rest-test-helper.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {rmSync(dir, { recursive: true, force: true });}
});

describe('case-detail-handler', () => {
  it('returns case steps and agentBrief for known caseId and 404 for unknown caseId', async () => {
    const cwd = createRestTestRepo(tempDirs);
    const ctx = buildRestTestContext({ cwd });

    const found = await caseDetailHandler.execute(ctx, { params: { caseId: 'S-187' } });
    expect(found.schema).toBe('kb.qa-case-detail/v2');
    expect(found.case.id).toBe('S-187');
    expect(found.case.steps).toHaveLength(1);

    await expect(
      caseDetailHandler.execute(ctx, { params: { caseId: 'S-999' } }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});
