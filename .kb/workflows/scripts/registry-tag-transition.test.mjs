import assert from 'node:assert/strict';
import test from 'node:test';
import { transitionRegistryTags } from './registry-tag-transition.mjs';

const registry = 'http://127.0.0.1:4873';

function registryHarness(initial = {}) {
  const tags = new Map(Object.entries(initial).map(([name, value]) => [name, { ...value }]));
  const calls = [];
  const runNpm = (args, env) => {
    calls.push({ args, env });
    if (args[0] === 'view') return JSON.stringify(tags.get(args[1]) ?? {});
    if (args[0] !== 'dist-tag') throw new Error(`unexpected npm command: ${args.join(' ')}`);
    const operation = args[1];
    if (operation === 'add') {
      const match = /^(.*)@([^@]+)$/.exec(args[2]);
      if (!match) throw new Error(`invalid package identity: ${args[2]}`);
      const [, packageName, version] = match;
      const packageTags = tags.get(packageName) ?? {};
      packageTags[args[3]] = version;
      tags.set(packageName, packageTags);
      return '';
    }
    if (operation === 'rm') {
      const packageTags = tags.get(args[2]) ?? {};
      delete packageTags[args[3]];
      tags.set(args[2], packageTags);
      return '';
    }
    throw new Error(`unexpected dist-tag operation: ${operation}`);
  };
  return { tags, calls, runNpm };
}

test('reads all prior tags before writes and leaves packages already at target untouched', () => {
  const h = registryHarness({
    '@kb-labs/a': { latest: '1.0.0' },
    '@kb-labs/b': { latest: '2.0.0' },
  });
  const result = transitionRegistryTags({
    artifacts: [
      { name: '@kb-labs/a', version: '1.0.0' },
      { name: '@kb-labs/b', version: '2.1.0' },
    ],
    registry, tag: 'latest', env: {}, runNpm: h.runNpm, sleep: () => {},
  });

  assert.deepEqual(result, { moved: ['@kb-labs/b'] });
  assert.deepEqual(h.calls.slice(0, 2).map(call => call.args.slice(0, 3)), [
    ['view', '@kb-labs/a', 'dist-tags'],
    ['view', '@kb-labs/b', 'dist-tags'],
  ]);
  assert.equal(h.calls[2].args[0], 'dist-tag');
  assert.equal(h.tags.get('@kb-labs/a').latest, '1.0.0');
  assert.equal(h.tags.get('@kb-labs/b').latest, '2.1.0');
});

test('accepts a failed tag-add response only after registry readback confirms it landed', () => {
  const h = registryHarness();
  let firstAdd = true;
  const runNpm = (args, env) => {
    const result = h.runNpm(args, env);
    if (args[0] === 'dist-tag' && args[1] === 'add' && firstAdd) {
      firstAdd = false;
      throw new Error('npm lost the successful write response');
    }
    return result;
  };
  const result = transitionRegistryTags({
    artifacts: [{ name: '@kb-labs/a', version: '1.0.0' }],
    registry, tag: 'latest', env: {}, runNpm, sleep: () => {},
  });

  assert.deepEqual(result, { moved: ['@kb-labs/a'] });
  assert.equal(h.tags.get('@kb-labs/a').latest, '1.0.0');
  assert.equal(h.calls.filter(call => call.args[0] === 'dist-tag' && call.args[1] === 'add').length, 1);
});

test('rolls back earlier writes after a genuine failure and rethrows the original error', () => {
  const h = registryHarness({ '@kb-labs/a': { latest: '1.0.0' } });
  const originalError = new Error('registry rejected second package');
  const runNpm = (args, env) => {
    if (args[0] === 'dist-tag' && args[1] === 'add' && args[2] === '@kb-labs/b@2.0.0') throw originalError;
    return h.runNpm(args, env);
  };

  assert.throws(() => transitionRegistryTags({
    artifacts: [
      { name: '@kb-labs/a', version: '1.1.0' },
      { name: '@kb-labs/b', version: '2.0.0' },
    ],
    registry, tag: 'latest', env: {}, runNpm, sleep: () => {},
  }), error => error === originalError);

  assert.equal(h.tags.get('@kb-labs/a').latest, '1.0.0');
  assert.equal(h.tags.has('@kb-labs/b'), false);
  assert.ok(h.calls.some(call => call.args[0] === 'dist-tag' && call.args[1] === 'add' && call.args[2] === '@kb-labs/a@1.0.0'));
});

test('warns without rolling back when a successful tag write is not yet visible', () => {
  const h = registryHarness({ '@kb-labs/a': { latest: '1.0.0' } });
  const warnings = [];
  let staleReads = 0;
  const runNpm = (args, env) => {
    if (args[0] === 'view' && args[1] === '@kb-labs/a' && h.tags.get('@kb-labs/a')?.latest === '2.0.0' && staleReads < 5) {
      staleReads += 1;
      return JSON.stringify({ latest: '1.0.0' });
    }
    return h.runNpm(args, env);
  };
  const result = transitionRegistryTags({
    artifacts: [{ name: '@kb-labs/a', version: '2.0.0' }],
    registry, tag: 'latest', env: {}, runNpm, sleep: () => {}, warn: message => warnings.push(message),
  });

  assert.deepEqual(result, { moved: ['@kb-labs/a'] });
  assert.equal(h.tags.get('@kb-labs/a').latest, '2.0.0');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /not yet visible as 2\.0\.0/);
  assert.equal(h.calls.filter(call => call.args[0] === 'dist-tag' && call.args[1] === 'add').length, 1);
});

test('requiring readback rolls back a successful tag write that cannot be confirmed', () => {
  const h = registryHarness({ '@kb-labs/a': { canary: '1.0.0', latest: '1.0.0' } });
  const runNpm = (args, env) => {
    if (args[0] === 'view' && h.tags.get('@kb-labs/a').canary === '2.0.0') {
      return JSON.stringify({ canary: '1.0.0', latest: '1.0.0' });
    }
    return h.runNpm(args, env);
  };

  assert.throws(() => transitionRegistryTags({
    artifacts: [{ name: '@kb-labs/a', version: '2.0.0' }],
    registry, tag: 'canary', env: {}, runNpm, sleep: () => {}, requireVisible: true,
  }), /not yet visible as 2\.0\.0/);
  assert.deepEqual(h.tags.get('@kb-labs/a'), { canary: '1.0.0', latest: '1.0.0' });
});

test('keeps polling past transient readback errors in recovery and visibility loops without rolling back', () => {
  // Post-write visibility loop: transient 502 then success
  const h1 = registryHarness({ '@kb-labs/a': { latest: '1.0.0' } });
  let viewAfterWrite = 0;
  const runNpm1 = (args, env) => {
    if (args[0] === 'view' && h1.tags.get('@kb-labs/a')?.latest === '2.0.0') {
      viewAfterWrite += 1;
      if (viewAfterWrite === 1) throw new Error('HTTP 502 Bad Gateway');
    }
    return h1.runNpm(args, env);
  };
  const r1 = transitionRegistryTags({
    artifacts: [{ name: '@kb-labs/a', version: '2.0.0' }],
    registry, tag: 'latest', env: {}, runNpm: runNpm1, sleep: () => {}, requireVisible: true,
  });
  assert.deepEqual(r1, { moved: ['@kb-labs/a'] });
  assert.equal(viewAfterWrite, 2);
  assert.equal(h1.tags.get('@kb-labs/a').latest, '2.0.0');

  // Recovery loop after lost add response: transient timeout then confirmed landed
  const h2 = registryHarness({ '@kb-labs/a': { latest: '1.0.0' } });
  let recoveryViews = 0;
  let addFailedOnce = false;
  const runNpm2 = (args, env) => {
    if (args[0] === 'dist-tag' && args[1] === 'add' && !addFailedOnce) {
      addFailedOnce = true;
      h2.runNpm(args, env);
      throw new Error('ETIMEDOUT waiting for response');
    }
    if (args[0] === 'view' && addFailedOnce && recoveryViews < 1) {
      recoveryViews += 1;
      throw new Error('E503 service unavailable');
    }
    return h2.runNpm(args, env);
  };
  const r2 = transitionRegistryTags({
    artifacts: [{ name: '@kb-labs/a', version: '2.0.0' }],
    registry, tag: 'latest', env: {}, runNpm: runNpm2, sleep: () => {}, requireVisible: true,
  });
  assert.deepEqual(r2, { moved: ['@kb-labs/a'] });
  assert.equal(recoveryViews, 1);
  assert.equal(h2.tags.get('@kb-labs/a').latest, '2.0.0');
});
