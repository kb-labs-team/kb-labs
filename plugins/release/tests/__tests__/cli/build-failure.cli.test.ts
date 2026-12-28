import { afterEach, describe, expect, it } from 'vitest';
import { createFailingBuildRepo, runFailingBuild } from '../build-failure-fixture.js';

let repo: ReturnType<typeof createFailingBuildRepo> | undefined;

afterEach(() => {
  repo?.cleanup();
  repo = undefined;
});

describe('release:build real failing child package diagnostics', () => {
  it('executes a real failing child package build and preserves stdout error + stderr warning', async () => {
    repo = createFailingBuildRepo();
    const result = await runFailingBuild(repo.root);

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        cause: expect.stringContaining('FIXTURE_BUILD_STDOUT_ERROR: module resolution failed'),
      },
    });
    expect((result as { error: { cause: string } }).error.cause).toContain(
      'FIXTURE_BUILD_STDERR_WARNING: optional metadata unavailable',
    );
  });
});
