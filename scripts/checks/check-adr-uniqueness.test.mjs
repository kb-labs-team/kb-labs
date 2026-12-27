import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HISTORICAL_DUPLICATE_ADR_GROUPS,
  findDuplicateAdrIssues,
} from './check-adr-uniqueness.mjs';

test('accepts unique ADR IDs and frozen historical groups', () => {
  const files = [
    'docs/adr/0069-documentation-architecture-solo-first.md',
    'docs/adr/0070-marketplace-mcp-catalog-and-oauth.md',
    ...Object.values(HISTORICAL_DUPLICATE_ADR_GROUPS).flat(),
  ];
  assert.deepEqual(findDuplicateAdrIssues(files), []);
});

test('flags a new collision on ADR-0069 or any non-frozen ID', () => {
  const issues = findDuplicateAdrIssues([
    'docs/adr/0069-documentation-architecture-solo-first.md',
    'docs/adr/0069-marketplace-mcp-catalog-and-oauth.md',
  ]);
  assert.equal(issues.length, 2);
  assert.equal(issues[0].check, 'adr-uniqueness');
  assert.equal(issues[0].severity, 'error');
  assert.match(issues[0].message, /docs\/adr::0069/);
});

test('flags an extra file added to a frozen historical duplicate group', () => {
  const issues = findDuplicateAdrIssues([
    'docs/adr/0001-architecture-and-repository-layout.md',
    'docs/adr/0001-monorepo-consolidation.md',
    'docs/adr/0001-sneaky-third-adr.md',
  ]);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].file, 'docs/adr/0001-sneaky-third-adr.md');
  assert.match(issues[0].message, /frozen historical group/);
});

test('ignores non-ADR files and respects plugin- prefix namespace', () => {
  const issues = findDuplicateAdrIssues([
    'docs/adr/0001-architecture-and-repository-layout.md',
    'docs/adr/plugin-0001-architecture-and-repository-layout.md',
    'docs/adr/platform-root-priority-audit.md',
    'docs/qa/scenarios/S-001-a.md',
    'docs/qa/scenarios/S-001-b.md',
  ]);
  assert.deepEqual(issues, []);
});
