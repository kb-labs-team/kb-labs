import assert from 'node:assert/strict';
import { test } from 'node:test';

import { validate, validateBody, validateTitle } from './validate-pr-description.mjs';

const goodBody = `
## What

Add a validate-pr-description script that checks title and body structure.

## Why

Keep PR descriptions consistent and reviewable across the workspace.

## How verified

Ran the new unit tests with node --test.

## Plan / Reference

<!-- Link to the plan, ticket, or design doc this PR follows, if any -->

## Checklist

- [ ] pnpm check:affected passes
`;

test('accepts a conventional title with a real message', () => {
  assert.deepEqual(validateTitle('feat(release): add validate-pr-description script'), []);
});

test('accepts an optional trailing task tag', () => {
  assert.deepEqual(validateTitle('fix(cli): reject empty PR titles [CU-123]'), []);
});

test('rejects a title with no type prefix', () => {
  const errors = validateTitle('added the thing');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /must look like/);
});

test('rejects a generic message even with a valid type', () => {
  const errors = validateTitle('fix: wip');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /too generic/);
});

test('accepts a fully filled-in body', () => {
  assert.deepEqual(validateBody(goodBody), []);
});

test('flags missing sections', () => {
  const errors = validateBody('## What\n\nDid a thing that matters here.\n');
  assert.deepEqual(errors, [
    'Missing "## Why" section — see .github/PULL_REQUEST_TEMPLATE.md.',
    'Missing "## How verified" section — see .github/PULL_REQUEST_TEMPLATE.md.',
    'Missing "## Plan / Reference" section — see .github/PULL_REQUEST_TEMPLATE.md.',
    'Missing "## Checklist" section — see .github/PULL_REQUEST_TEMPLATE.md.',
  ]);
});

test('flags a section left as only the template placeholder', () => {
  const body = goodBody.replace(
    'Add a validate-pr-description script that checks title and body structure.',
    '<!-- What did you actually change? -->',
  );
  const errors = validateBody(body);
  assert.deepEqual(errors, ['"## What" is empty or still just the template placeholder — fill it in.']);
});

test('validate combines title and body errors', () => {
  const errors = validate({ title: 'wip', body: '' });
  assert.ok(errors.length >= 2);
});

const goodV2Body = `
## Summary

Replace hardcoded journey shards with manifest loading from tools/kb-journey/shards.yaml.

## Product Cases & Architecture

Touches CI shard selection and PR description lint (S-262, ADR-0050).

## Verification Highlights

Confirmed matrix output matches shards.yaml (16 shards) and read-only workflow lint passes.

## Live Verification & Real-Data Journey

- Live run executed: yes — verified matrix output against live shards manifest in CI workflow.
- Real-data Journey added or updated: N/A (CI shard manifest loader only; no user-facing behavior change).

## Reference

Wave 0B/0C plan
`;

test('accepts a valid v2 body', () => {
  assert.deepEqual(validateBody(goodV2Body), []);
});

test('flags missing v2 sections', () => {
  const errors = validateBody('## Summary\n\nShort summary with enough characters.\n');
  assert.deepEqual(errors, [
    'Missing "## Product Cases & Architecture" section — see .github/PULL_REQUEST_TEMPLATE.md.',
    'Missing "## Verification Highlights" section — see .github/PULL_REQUEST_TEMPLATE.md.',
    'Missing "## Live Verification & Real-Data Journey" section — see .github/PULL_REQUEST_TEMPLATE.md.',
    'Missing "## Reference" section — see .github/PULL_REQUEST_TEMPLATE.md.',
  ]);
});

test('flags a placeholder-only v2 section', () => {
  const body = goodV2Body.replace(
    'Replace hardcoded journey shards with manifest loading from tools/kb-journey/shards.yaml.',
    '<!-- 2–4 lines: what changed and why. -->',
  );
  assert.deepEqual(validateBody(body), [
    '"## Summary" is empty or still just the template placeholder — fill it in.',
  ]);
});

test('rejects raw test-runner log dumps in v2 Verification Highlights', () => {
  const body = goodV2Body.replace(
    'Confirmed matrix output matches shards.yaml (16 shards) and read-only workflow lint passes.',
    'Test Files  12 passed (12)\nℹ tests 142',
  );
  assert.deepEqual(validateBody(body), [
    '"## Verification Highlights" must summarize behavioral verification rather than pasting raw test-runner logs.',
  ]);
});
