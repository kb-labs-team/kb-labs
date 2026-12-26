import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOT_MARKER,
  extractThreadSlug,
  planDocsBotActions,
  threadMarker,
} from './docs-bot-reconcile.mjs';

const OWNER = 'kb-labs-team';
const REPO = 'kb-labs';

function makePage(overrides = {}) {
  return {
    slug: 'deploy/node-fleet',
    docPath: '/en/deploy/node-fleet',
    stalenessRisk: 'high',
    matchKind: 'exact',
    matchedOwner: 'source:C4Diagram:c3-node-fleet',
    matchedFiles: ['services/host-agent/app/src/lease-worker.ts'],
    sourceReferences: ['C4Diagram:c3-node-fleet'],
    ...overrides,
  };
}

test('new PR creates inline threads tagged with docs-bot-thread and docs-bot-v1 markers', () => {
  const page = makePage();
  const result = planDocsBotActions({
    affected: [page],
    existingThreads: [],
    prFiles: [{ filename: 'services/host-agent/app/src/lease-worker.ts', patch: '@@ -1,1 +1,2 @@\n+line' }],
    owner: OWNER,
    repo: REPO,
  });

  assert.equal(result.threadsToResolve.length, 0);
  assert.equal(result.threadsToCreate.length, 1);
  const body = result.threadsToCreate[0].body;
  assert.ok(body.includes(threadMarker(page.slug)));
  assert.ok(body.includes(BOT_MARKER));
  assert.equal(extractThreadSlug(body), page.slug);
  assert.ok(result.summaryBody.includes('<!-- docs-agent-review-queue:v1 -->'));
  assert.ok(result.summaryBody.includes('⏳ Unresolved thread'));
});

test('synchronize preserves manually resolved threads without recreating them', () => {
  const page = makePage();
  const result = planDocsBotActions({
    affected: [page],
    existingThreads: [
      {
        id: 'PRRT_resolved_1',
        isResolved: true,
        path: 'services/host-agent/app/src/lease-worker.ts',
        body: `note\n${threadMarker(page.slug)}\n${BOT_MARKER}`,
      },
    ],
    prFiles: [{ filename: 'services/host-agent/app/src/lease-worker.ts', patch: '@@ -1,1 +1,2 @@\n+line' }],
    owner: OWNER,
    repo: REPO,
  });

  assert.equal(result.threadsToCreate.length, 0);
  assert.equal(result.threadsToResolve.length, 0);
  assert.equal(result.stats.keptResolved, 1);
  assert.ok(result.summaryBody.includes('✅ Thread resolved'));
});

test('synchronize auto-resolves thread when PR updates the affected doc MDX or c4-diagrams.ts', () => {
  const mdxPage = makePage({
    slug: 'use/quick-start',
    docPath: '/en/use/quick-start',
    matchKind: 'zone',
    matchedOwner: 'cli/bin/**',
    matchedFiles: ['cli/bin/src/index.ts'],
    sourceReferences: undefined,
  });
  const c4Page = makePage();

  const result = planDocsBotActions({
    affected: [mdxPage, c4Page],
    existingThreads: [
      {
        id: 'PRRT_mdx',
        isResolved: false,
        path: 'cli/bin/src/index.ts',
        body: `${threadMarker('use/quick-start')}\n${BOT_MARKER}`,
      },
      {
        id: 'PRRT_c4',
        isResolved: false,
        path: 'services/host-agent/app/src/lease-worker.ts',
        body: `${threadMarker('deploy/node-fleet')}\n${BOT_MARKER}`,
      },
    ],
    prFiles: [
      { filename: 'cli/bin/src/index.ts', patch: '@@ -1 +1 @@\n+x' },
      { filename: 'services/host-agent/app/src/lease-worker.ts', patch: '@@ -1 +1 @@\n+y' },
      { filename: 'sites/web/apps/docs/content/en/use/quick-start.mdx', patch: '@@ -1 +1 @@\n+updated' },
      { filename: 'sites/web/apps/docs/lib/c4-diagrams.ts', patch: '@@ -1 +1 @@\n+updated' },
    ],
    owner: OWNER,
    repo: REPO,
  });

  assert.equal(result.threadsToCreate.length, 0);
  assert.deepEqual(
    result.threadsToResolve.map((t) => [t.threadId, t.reason]),
    [
      ['PRRT_mdx', 'updated_in_pr'],
      ['PRRT_c4', 'updated_in_pr'],
    ],
  );
  assert.ok(result.summaryBody.includes('✅ Updated in PR'));
});

test('synchronize auto-resolves thread when code change is reverted', () => {
  const result = planDocsBotActions({
    affected: [],
    existingThreads: [
      {
        id: 'PRRT_stale',
        isResolved: false,
        path: 'services/host-agent/app/src/lease-worker.ts',
        body: `${threadMarker('deploy/node-fleet')}\n${BOT_MARKER}`,
      },
    ],
    prFiles: [],
    owner: OWNER,
    repo: REPO,
  });

  assert.equal(result.threadsToCreate.length, 0);
  assert.deepEqual(result.threadsToResolve, [
    { threadId: 'PRRT_stale', slug: 'deploy/node-fleet', reason: 'no_longer_affected' },
  ]);
  assert.ok(result.summaryBody.includes('Auto-resolved 1 previous review thread(s)'));
});

test('recognizes legacy bot threads without docs-bot-thread marker', () => {
  const legacyBody = `📚 **Check doc page:** [\`deploy/node-fleet\`](https://docs.kblabs.ru/en/deploy/node-fleet)\n\n${BOT_MARKER}`;
  assert.equal(extractThreadSlug(legacyBody), 'deploy/node-fleet');

  const result = planDocsBotActions({
    affected: [makePage()],
    existingThreads: [
      {
        id: 'PRRT_legacy',
        isResolved: true,
        path: 'services/host-agent/app/src/lease-worker.ts',
        body: legacyBody,
      },
    ],
    prFiles: [{ filename: 'services/host-agent/app/src/lease-worker.ts', patch: '@@ -1 +1 @@\n+x' }],
    owner: OWNER,
    repo: REPO,
  });

  assert.equal(result.threadsToCreate.length, 0);
  assert.equal(result.threadsToResolve.length, 0);
});

test('open existing threads plus newly created threads never exceed maxInline', () => {
  const pages = Array.from({ length: 7 }, (_, i) =>
    makePage({
      slug: `use/page-${i}`,
      docPath: `/en/use/page-${i}`,
      matchedFiles: [`cli/bin/src/f${i}.ts`],
      sourceReferences: undefined,
      matchKind: 'zone',
      matchedOwner: 'cli/bin/**',
    }),
  );
  const existingThreads = pages.slice(0, 3).map((p, i) => ({
    id: `PRRT_open_${i}`,
    isResolved: false,
    path: p.matchedFiles[0],
    body: `${threadMarker(p.slug)}\n${BOT_MARKER}`,
  }));
  const prFiles = pages.map((p) => ({ filename: p.matchedFiles[0], patch: '@@ -1 +1 @@\n+x' }));

  const result = planDocsBotActions({
    affected: pages,
    existingThreads,
    prFiles,
    maxInline: 5,
    owner: OWNER,
    repo: REPO,
  });

  assert.equal(result.stats.keptOpen, 3);
  assert.equal(result.threadsToCreate.length, 2);
  assert.equal(result.stats.keptOpen + result.threadsToCreate.length, 5);
  assert.ok(result.summaryBody.includes('ℹ️ Review in queue'));
});
