import { rmSync } from 'node:fs';
import { InMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import proposalCreateHandler from '../../src/rest/handlers/proposal-create-handler.js';
import { buildRestTestContext, createRestTestRepo } from './rest-test-helper.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {rmSync(dir, { recursive: true, force: true });}
});

describe('proposal-create-handler', () => {
  it('creates case and surface proposals and rejects missing reason or missing propose permission', async () => {
    const cwd = createRestTestRepo(tempDirs);
    const db = new InMemoryDocumentDatabase();

    await expect(
      proposalCreateHandler.execute(
        buildRestTestContext({ cwd, db, permissions: ['plugin:@kb-labs/qa:access'] }),
        { body: { caseId: 'S-187', reason: 'Denied' } },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(
      proposalCreateHandler.execute(buildRestTestContext({ cwd, db }), {
        body: { caseId: 'S-187', reason: '' },
      }),
    ).rejects.toMatchObject({ statusCode: 400 });

    const caseProp = await proposalCreateHandler.execute(buildRestTestContext({ cwd, db }), {
      body: { caseId: 'S-187', reason: 'Update expectation' },
    });
    expect(caseProp.caseId).toBe('S-187');
    expect(caseProp.status).toBe('pending');

    const surfaceProp = await proposalCreateHandler.execute(buildRestTestContext({ cwd, db }), {
      body: { surfaceId: 'cli:kb demo unmapped', reason: 'Author case' },
    });
    expect(surfaceProp.surfaceId).toBe('cli:kb demo unmapped');
    expect(surfaceProp.trigger).toBe('unmapped_surface');
  });
});
