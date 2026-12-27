import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  ASSURANCE_CARD_MARKER,
  CANONICAL_REPO_URL,
  CANONICAL_SITE_URL,
  LEGACY_REPO_SLUG,
  parseAssuranceCardMetadata,
  renderAssuranceCard,
  shouldReplaceAssuranceCard,
  validateAssuranceCardMarkdown,
  validateGalleryManifest,
} from './ui-ux-verification.mjs';

const SHA_A = 'a'.repeat(64);
const HEAD_SHA = '2d430e7474abcdef1234';

function buildFullMatrixItems() {
  const items = [];
  for (const theme of ['light', 'dark']) {
    for (const locale of ['en', 'ru']) {
      for (const viewport of ['1440x900', '390x844']) {
        items.push({
          artifactId: `shot-${theme}-${locale}-${viewport}`,
          mime: theme === 'dark' ? 'image/webp' : 'image/png',
          sizeBytes: 12_345,
          sha256: SHA_A,
          theme,
          locale,
          viewport,
          state: 'default',
          alt: `Studio ${theme} ${locale} ${viewport}`,
          url: `/gallery/run-20261227-01/shot-${theme}-${locale}-${viewport}.${theme === 'dark' ? 'webp' : 'png'}`,
          checks: {
            consoleErrors: 0,
            pageErrors: 0,
            httpErrors: 0,
            horizontalOverflow: false,
          },
        });
      }
    }
  }
  return items;
}

function buildCardInput(overrides = {}) {
  return {
    workflow: 'quality-assurance',
    runId: 'run-20261227-01',
    headSha: HEAD_SHA,
    diffStat: '4 files changed, 120 insertions(+), 18 deletions(-)',
    runUrl: 'https://studio.kblabs.ru/workflows/runs/run-20261227-01',
    updatedAt: '2026-12-27T17:00:00.000Z',
    stages: [
      { key: 'static-gates', status: 'pass', summary: 'All deterministic gates green' },
      { key: 'architect-review', status: 'pass', summary: 'AR-01..AR-08 satisfied' },
      { key: 'adversarial-qa', status: 'fixed', summary: '2 edge cases caught -> fixed -> verified' },
      { key: 'functional-journey', status: 'pass', summary: 'S-021.10 verified live' },
      { key: 'ui-ux-review', status: 'pass', summary: 'Light/Dark EN/RU matrix clean' },
    ],
    ...overrides,
  };
}

test('accepts a full Light/Dark EN/RU desktop/mobile PNG/WebP gallery manifest', () => {
  const errors = validateGalleryManifest({
    requireFullMatrix: true,
    items: buildFullMatrixItems(),
  });
  assert.deepEqual(errors, []);
});

test('rejects SVG, base64 fields, data URLs, duplicate ids, bad sha256, and runtime errors', () => {
  const errors = validateGalleryManifest({
    requireFullMatrix: true,
    items: [
      {
        artifactId: 'dup-shot',
        mime: 'image/svg+xml',
        sizeBytes: 0,
        sha256: 'not-hex',
        theme: 'sepia',
        locale: 'fr',
        viewport: '800x600',
        state: '',
        alt: '',
        base64: 'AAAA',
        url: 'data:image/png;base64,iVBORw0KGgo=',
        checks: {
          consoleErrors: 1,
          pageErrors: 2,
          httpErrors: 1,
          horizontalOverflow: true,
        },
      },
      {
        artifactId: 'dup-shot',
        mime: 'image/png',
        sizeBytes: 100,
        sha256: SHA_A,
        theme: 'light',
        locale: 'en',
        viewport: '1440x900',
        state: 'default',
        alt: 'Valid duplicate',
      },
    ],
  });

  assert.ok(errors.some((e) => e.includes('SVG is rejected')));
  assert.ok(errors.some((e) => e.includes('duplicated')));
  assert.ok(errors.some((e) => e.includes('base64 is forbidden')));
  assert.ok(errors.some((e) => e.includes('non-empty safe http(s) or relative path')));
  assert.ok(errors.some((e) => e.includes('without inline data URIs')));
  assert.ok(errors.some((e) => e.includes('sha256')));
  assert.ok(errors.some((e) => e.includes('consoleErrors')));
  assert.ok(errors.some((e) => e.includes('pageErrors')));
  assert.ok(errors.some((e) => e.includes('httpErrors')));
  assert.ok(errors.some((e) => e.includes('horizontalOverflow')));
  assert.ok(errors.some((e) => e.includes('Missing matrix capture')));
});

test('renders and validates a branded KB Labs Assurance card with embedded metadata', () => {
  const markdown = renderAssuranceCard(buildCardInput());
  assert.ok(markdown.includes(ASSURANCE_CARD_MARKER));
  assert.ok(markdown.includes(CANONICAL_REPO_URL));
  assert.ok(markdown.includes(CANONICAL_SITE_URL));
  assert.ok(!markdown.includes(LEGACY_REPO_SLUG));
  assert.ok(markdown.includes('2 edge cases caught -> fixed -> verified'));
  assert.deepEqual(validateAssuranceCardMarkdown(markdown), []);

  const meta = parseAssuranceCardMetadata(markdown);
  assert.equal(meta?.workflow, 'quality-assurance');
  assert.equal(meta?.runId, 'run-20261227-01');
  assert.equal(meta?.headSha, HEAD_SHA);
});

test('rejects legacy repo slug and missing marker in assurance card markdown', () => {
  const badCard = `### Old Card\nhttps://github.com/${LEGACY_REPO_SLUG}/pull/1\n`;
  const errors = validateAssuranceCardMarkdown(badCard);
  assert.ok(errors.some((e) => e.includes(ASSURANCE_CARD_MARKER)));
  assert.ok(errors.some((e) => e.includes(LEGACY_REPO_SLUG)));
  assert.ok(errors.some((e) => e.includes('kb-labs-assurance-meta')));
});

test('prevents stale workflow runs from overwriting a newer assurance card', () => {
  const newerCard = renderAssuranceCard(buildCardInput({ updatedAt: '2026-12-27T17:10:00.000Z' }));
  const staleCheck = shouldReplaceAssuranceCard(
    newerCard,
    buildCardInput({ updatedAt: '2026-12-27T17:05:00.000Z' }),
  );
  assert.equal(staleCheck.replace, false);
  assert.equal(staleCheck.reason, 'stale-run-for-same-sha');

  const freshCheck = shouldReplaceAssuranceCard(
    newerCard,
    buildCardInput({ updatedAt: '2026-12-27T17:15:00.000Z' }),
  );
  assert.equal(freshCheck.replace, true);

  const missingTimestampCheck = shouldReplaceAssuranceCard(
    newerCard,
    buildCardInput({ updatedAt: undefined }),
  );
  assert.equal(missingTimestampCheck.replace, false);
  assert.equal(missingTimestampCheck.reason, 'missing-incoming-timestamp');
});

test('CLI validates gallery JSON and assurance card markdown files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-ux-verify-'));
  try {
    const galleryPath = path.join(tmpDir, 'gallery.json');
    const cardPath = path.join(tmpDir, 'card.md');
    const cardInputPath = path.join(tmpDir, 'card.json');
    const cardInput = buildCardInput();
    fs.writeFileSync(galleryPath, JSON.stringify({ requireFullMatrix: true, items: buildFullMatrixItems() }));
    fs.writeFileSync(cardPath, renderAssuranceCard(cardInput));
    fs.writeFileSync(cardInputPath, JSON.stringify(cardInput));

    const scriptPath = path.resolve('scripts/ci/ui-ux-verification.mjs');
    execFileSync(process.execPath, [scriptPath, '--validate-gallery', galleryPath, '--validate-card', cardPath], {
      stdio: 'pipe',
    });

    const rendered = execFileSync(process.execPath, [scriptPath, '--render-card', cardInputPath], {
      encoding: 'utf8',
    });
    assert.ok(!rendered.includes('{"issues":'));
    assert.deepEqual(validateAssuranceCardMarkdown(rendered), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
