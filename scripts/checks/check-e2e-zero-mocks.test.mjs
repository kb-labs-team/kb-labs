import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkE2EZeroMocks, scanE2EFile } from './check-e2e-zero-mocks.mjs';

function makeTempRepo(files, burnlist = { entries: {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-zero-mock-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  mkdirSync(join(dir, 'scripts/checks'), { recursive: true });
  writeFileSync(join(dir, 'scripts/checks/e2e-mock-burnlist.json'), JSON.stringify(burnlist), 'utf8');
  return dir;
}

test('flags page.route, context.route, page.context().route, routeWebSocket, and module mocks', () => {
  const sample = [
    `await page.route('**/api/**', r => r.fulfill({ json: {} }))`,
    `await context.route('**/api/**', r => r.continue())`,
    `await page.context().route('**/api/**', r => r.abort())`,
    `await page.routeWebSocket(/\\/ws/, ws => ws.close())`,
    `vi.mock('../client.js', () => ({}))`,
  ].join('\n');
  const res = scanE2EFile(sample, 'e2e/studio/scenarios/default/cases/bad.spec.ts');
  assert.equal(res.routeMockLines.length, 5);
});

test('scans tools/kb-journey/ as well as e2e/', () => {
  const repo = makeTempRepo(
    {
      'tools/kb-journey/suites/sample/helper.mjs': `await page.context().route('**/api/**', r => r.abort());`,
    },
    { entries: {} },
  );
  try {
    const issues = checkE2EZeroMocks(repo);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].file, 'tools/kb-journey/suites/sample/helper.mjs');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('flags UI-action page.evaluate(fetch POST) bypasses in e2e/studio', () => {
  const sample = `
    await page.evaluate(async (id) => {
      const r = await fetch('/api/v1/platform/mcp/oauth/start', {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
      return r.status;
    }, serverId);
  `;
  const res = scanE2EFile(sample, 'e2e/studio/scenarios/default/cases/oauth.spec.ts');
  assert.equal(res.uiEvalFetchLines.length, 1);
});

test('flags trivial expect(true).toBe(true) and ignores comments', () => {
  const sample = [
    `// page.route('**/api/**', r => r.abort())`,
    `/* vi.mock('x') */`,
    `expect(true).toBe(true);`,
  ].join('\n');
  const res = scanE2EFile(sample, 'e2e/gateway/scenarios/default/cases/x.spec.ts');
  assert.equal(res.routeMockLines.length, 0);
  assert.equal(res.trivialAssertionLines.length, 1);
});

test('enforces strict shrink-only burnlist ratchet', () => {
  const repo = makeTempRepo(
    {
      'e2e/studio/scenarios/default/cases/new-mock.spec.ts': `page.route('**/api/**', r => r.abort())`,
      'e2e/studio/scenarios/default/cases/stale.spec.ts': `test('clean', async () => {})`,
      'e2e/studio/scenarios/default/cases/grew.spec.ts': `page.route('a', x); page.route('b', x);`,
    },
    {
      entries: {
        'e2e/studio/scenarios/default/cases/stale.spec.ts': { maxRouteMocks: 1, maxUiEvalFetch: 0 },
        'e2e/studio/scenarios/default/cases/grew.spec.ts': { maxRouteMocks: 1, maxUiEvalFetch: 0 },
        'e2e/studio/scenarios/default/cases/deleted.spec.ts': { maxRouteMocks: 1, maxUiEvalFetch: 0 },
      },
    },
  );
  try {
    const issues = checkE2EZeroMocks(repo);
    assert.equal(issues.length, 4);
    assert.ok(issues.some((i) => i.file.endsWith('new-mock.spec.ts') && i.message.includes('Forbidden mock')));
    assert.ok(issues.some((i) => i.file.endsWith('grew.spec.ts') && i.message.includes('increased from burnlist max 1 to 2')));
    assert.ok(issues.some((i) => i.file.endsWith('e2e-mock-burnlist.json') && i.message.includes('stale.spec.ts')));
    assert.ok(issues.some((i) => i.file.endsWith('e2e-mock-burnlist.json') && i.message.includes('deleted.spec.ts')));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('clean repo matching its burnlist passes with zero issues', () => {
  const repo = makeTempRepo(
    {
      'e2e/studio/scenarios/default/cases/clean.spec.ts': `await page.getByRole('button', { name: 'Save' }).click();`,
      'e2e/studio/scenarios/default/cases/legacy.spec.ts': `page.route('**/api/**', r => r.abort());`,
    },
    {
      entries: {
        'e2e/studio/scenarios/default/cases/legacy.spec.ts': { maxRouteMocks: 1, maxUiEvalFetch: 0 },
      },
    },
  );
  try {
    assert.deepEqual(checkE2EZeroMocks(repo), []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('flags EventSource, WebSocket, and navigator.clipboard monkeypatches and enforces maxGlobalPatches', () => {
  const sample = [
    `window.EventSource = FixtureEventSource;`,
    `globalThis.WebSocket = FakeWs;`,
    `Object.defineProperty(navigator, 'clipboard', { value: {} });`,
  ].join('\n');
  const res = scanE2EFile(sample, 'e2e/studio/scenarios/default/cases/patch.spec.ts');
  assert.equal(res.globalPatchLines.length, 3);

  const repo = makeTempRepo(
    {
      'e2e/studio/scenarios/default/cases/patch.spec.ts': sample,
      'e2e/studio/scenarios/default/cases/stale-patch.spec.ts': `test('ok', async () => {})`,
    },
    {
      entries: {
        'e2e/studio/scenarios/default/cases/stale-patch.spec.ts': { maxRouteMocks: 0, maxUiEvalFetch: 0, maxGlobalPatches: 1 },
      },
    },
  );
  try {
    const issues = checkE2EZeroMocks(repo);
    assert.equal(issues.length, 2);
    assert.ok(issues.some((i) => i.file.endsWith('patch.spec.ts') && i.message.includes('override')));
    assert.ok(issues.some((i) => i.file.endsWith('e2e-mock-burnlist.json') && i.message.includes('maxGlobalPatches')));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('counts direct, bracket and descriptor overrides without flagging real API use', () => {
  const sample = [
    'window.EventSource === EventSource',
    'globalThis.WebSocket == undefined',
    'await navigator.clipboard.writeText(value)',
    'await navigator.clipboard.readText()',
    '// navigator.clipboard = fake',
    'window["EventSource"] = FakeEvents',
    'Object.defineProperty(globalThis, "WebSocket", descriptor)',
    'navigator.clipboard = fake',
    'window.navigator.clipboard.writeText = fakeWrite',
    'Object.defineProperty(navigator.clipboard, "readText", descriptor)',
    'Object.defineProperty(globalThis.navigator, "clipboard", descriptor)',
  ].join('\n');
  const file = 'e2e/browser/patch.spec.ts';
  assert.deepEqual(scanE2EFile(sample, file).globalPatchLines.map(hit => hit.line), [6, 7, 8, 9, 10, 11]);
  const repo = makeTempRepo({ [file]: sample });
  try {
    assert.deepEqual(checkE2EZeroMocks(repo, { entries: { [file]: { maxGlobalPatches: 6 } } }), []);
    const issues = checkE2EZeroMocks(repo, { entries: { [file]: { maxGlobalPatches: 5 } } });
    assert.equal(issues.length, 1);
    assert.match(issues[0].message, /increased from burnlist max 5 to 6/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
