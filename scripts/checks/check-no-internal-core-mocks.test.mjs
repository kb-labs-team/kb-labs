import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  classifyMockSpecifier,
  findInternalCoreMocks,
  scanInternalCoreMocks,
} from './check-no-internal-core-mocks.mjs';

test('classifyMockSpecifier flags src/core and http-client specifiers', () => {
  assert.equal(classifyMockSpecifier('../../src/core/index.js'), 'internal-core');
  assert.equal(classifyMockSpecifier('../../../src/core/graph/index.js'), 'internal-core');
  assert.equal(classifyMockSpecifier('../../src/http-client.js'), 'http-client');
  assert.equal(classifyMockSpecifier('../utils/http-client'), 'http-client');
  assert.equal(classifyMockSpecifier('@kb-labs/sdk'), null);
  assert.equal(classifyMockSpecifier('node:fs/promises'), null);
});

test('findInternalCoreMocks reports exact line numbers and ignores comments', () => {
  const source = [
    "// vi.mock('../../src/core/commented.js', () => ({}));",
    '/* vi.mock("../../src/core/block.js", () => ({})); */',
    "import { vi } from 'vitest';",
    "vi.mock('../../src/core/index.js', () => ({}));",
    "vi.mock('../lib/http-client.js', () => ({}));",
  ].join('\n');

  assert.deepEqual(findInternalCoreMocks(source, 'plugins/demo/tests/cli/demo.cli.test.ts'), [
    {
      file: 'plugins/demo/tests/cli/demo.cli.test.ts',
      line: 4,
      specifier: '../../src/core/index.js',
      kind: 'internal-core',
    },
    {
      file: 'plugins/demo/tests/cli/demo.cli.test.ts',
      line: 5,
      specifier: '../lib/http-client.js',
      kind: 'http-client',
    },
  ]);
});

test('scanInternalCoreMocks scans plugin tests, test-utils.ts, and service __tests__', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'kb-core-mock-check-'));
  try {
    const write = (rel, content) => {
      const abs = path.join(root, rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    };

    write('plugins/alpha/tests/cli/a.cli.test.ts', "vi.mock('../../src/core/index.js', () => ({}));\n");
    write('plugins/alpha/tests/cli/test-utils.ts', "vi.mock('../../src/core/env.js', () => ({}));\n");
    write('plugins/beta/tests/cli/b.cli.spec.ts', "import { expect } from 'vitest';\n");
    write('services/gateway/src/http/__tests__/proxy.test.ts', "vi.mock('../../http-client.js', () => ({}));\n");

    const result = scanInternalCoreMocks(root);
    assert.equal(result.scannedFiles, 4);
    assert.equal(result.violations.length, 3);
    assert.deepEqual(result.byArea, {
      'plugins/alpha': 2,
      'services/gateway': 1,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
