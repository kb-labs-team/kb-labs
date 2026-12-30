import assert from 'node:assert/strict';
import test from 'node:test';
import { selectLauncherContracts } from './launcher-contract-selector.cjs';

const plan = (...paths) => ({
  changes: paths.map((path) => ({ paths: [path] })),
  warnings: [],
});

test('selects all launcher contract shards for launcher sources and direct shared dependencies', () => {
  for (const path of [
    'tools/kb-create/v2/contracts/contracts.go',
    'tools/kb-dev/cmd/main.go',
    'tools/clikit/diag/error.go',
    'core/platform/src/error-envelope/errors.catalog.json',
    'core/platform/contracts/ux-result/fixtures/valid/success.json',
    'adapters/openai/dist/kb-create.requirements.json',
    'adapters/vibeproxy/package.json',
    'services/gateway/app/kb-create.requirements.json',
    'core/config/dist/index.js',
    'e2e/kb-create/ci.zone.json',
    'scripts/ci/testdata/gateway-roots-schema2.json',
    '.goreleaser.yaml',
    '.github/actions/kb-create-install/action.yml',
    '.kb/release/flows/platform.yaml',
    'devkit.yaml',
    'tools/kb-create/go.mod',
    '.github/workflows/ci-pr.yml',
    'scripts/ci/affected-pr-gate.mjs',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
  ]) {
    assert.equal(selectLauncherContracts(plan(path)), true, `${path} must select launcher contracts`);
  }
});

test('unrelated globally watched TypeScript and suite changes do not select Go launcher contracts', () => {
  for (const path of [
    'core/contracts/src/index.ts',
    'shared/http/src/index.ts',
    'sdk/src/index.ts',
    'cli/bin/src/index.ts',
    'adapters/log-pino/src/index.ts',
    'plugins/mind/src/index.ts',
    'services/gateway/app/src/index.ts',
    'e2e/gateway/ci.zone.json',
    'e2e/auth/spec.ts',
    'docs/qa/README.md',
    '.github/ISSUE_TEMPLATE/bug_report.yml',
  ]) {
    assert.equal(selectLauncherContracts(plan(path)), false, `${path} must not select Go launcher contracts`);
  }
});

test('unrelated warnings do not trigger launcher contracts while unknown warning files fail closed', () => {
  assert.equal(selectLauncherContracts({ ...plan('docs/qa/README.md'), warnings: [{ type: 'uncovered', file: 'mystery.bin' }] }), true);
  assert.equal(selectLauncherContracts({ ...plan('docs/qa/README.md'), warnings: [{ type: 'uncovered', file: 'plugins/mind/src/index.ts' }] }), false);
  assert.equal(selectLauncherContracts({ ...plan('docs/qa/README.md'), warnings: [{ type: 'uncovered' }] }), true);
  assert.equal(selectLauncherContracts(plan('new-root-config.toml')), true);
  assert.equal(selectLauncherContracts(plan('tools/kb-new-tool/main.go')), true);
});

test('malformed or missing selection data fails closed', () => {
  for (const invalid of [null, {}, { changes: [], warnings: null }, { changes: [{}], warnings: [] },
    { changes: [{ paths: [''] }], warnings: [] }, { changes: 'bad', warnings: [] }]) {
    assert.throws(() => selectLauncherContracts(invalid), /Invalid launcher contract selection input/);
  }
});
