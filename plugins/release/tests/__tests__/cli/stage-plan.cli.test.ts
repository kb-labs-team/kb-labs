import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useLoader: vi.fn(() => ({ start: vi.fn(), succeed: vi.fn(), fail: vi.fn(), stop: vi.fn() })),
    useConfig: vi.fn().mockResolvedValue({}),
  };
});

vi.mock('../../../src/shared/publish-programmatic', () => ({
  publishPackagesProgrammatic: vi.fn().mockResolvedValue({
    published: [],
    alreadyPublished: [],
    failed: ['@scope/pkg'],
  }),
}));

import stagePlanCommand from '../../../src/cli/commands/stage-plan.js';
import { createFixtureTarball, initTempGitRepo, installPathShim, type TempGitRepo } from '../helpers/fixture-helpers.js';

let repo: TempGitRepo;
let planPath: string;
let restorePath: () => void;

describe('release:stage-plan JSON failure parity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repo = initTempGitRepo('kb-stage-plan-cli-', {
      packages: [{ dir: 'packages/pkg', name: '@scope/pkg', version: '1.0.0' }],
    });
    const pkgPath = repo.packagePaths['@scope/pkg']!;
    planPath = join(repo.root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        packages: [{ name: '@scope/pkg', path: pkgPath, nextVersion: '1.0.0' }],
      }),
      'utf-8',
    );
    const fixtureTarball = join(repo.root, 'fixture-pkg.tgz');
    createFixtureTarball(fixtureTarball, { name: '@scope/pkg', version: '1.0.0' });
    restorePath = installPathShim(
      join(repo.root, 'bin'),
      'npm',
      `
const { copyFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'pack') {
  const destIdx = args.indexOf('--pack-destination');
  const destDir = destIdx >= 0 ? args[destIdx + 1] : process.cwd();
  copyFileSync(${JSON.stringify(fixtureTarball)}, join(destDir, 'pkg.tgz'));
  process.stdout.write(JSON.stringify([{ filename: 'pkg.tgz' }]));
  process.exit(0);
}
process.exit(1);
`,
    );
  });

  afterEach(() => {
    restorePath();
    repo.cleanup();
  });

  // case: S-203.1
  it('returns the same staging failure in human and JSON modes', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });
    const flags = { 'plan-path': planPath, registry: 'http://127.0.0.1:4873' };
    const humanResult = await stagePlanCommand.execute(ctx, mockCLIInput({ flags }));
    const jsonResult = await stagePlanCommand.execute(ctx, mockCLIInput({ flags: { ...flags, json: true } }));

    expect(humanResult).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED' } });
    expect(jsonResult).toEqual(humanResult);
  });
});
