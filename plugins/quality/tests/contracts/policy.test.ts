import { describe, expect, it } from 'vitest';
import {
  DEFAULT_QUALITY_POLICY,
  DEFAULT_QUALITY_RUNTIME_SETTINGS,
  QUALITY_POLICY_SCHEMA,
  encodeStandardRefId,
  matchesStandardRefId,
} from '../../src/contracts/index.js';

const TS_IGNORE_TOKEN = ['@', 'ts-ignore'].join('');
const TS_EXPECT_ERROR_TOKEN = ['@', 'ts-expect-error'].join('');
const AS_ANY_TOKEN = ['as', 'any'].join(' ');

describe('contracts/policy — default policy invariants, diff-guard regexes, and standard ref slugs', () => {
  // case: S-475.4
  it('enforces warn < error modularity budget invariants and safe default policy structure', () => {
    expect(DEFAULT_QUALITY_POLICY.schema).toBe(QUALITY_POLICY_SCHEMA);
    expect(DEFAULT_QUALITY_POLICY.budgets.prodFileLines.warn).toBeGreaterThan(0);
    expect(DEFAULT_QUALITY_POLICY.budgets.prodFileLines.warn).toBeLessThan(
      DEFAULT_QUALITY_POLICY.budgets.prodFileLines.error,
    );
    expect(DEFAULT_QUALITY_POLICY.budgets.testFileLines.warn).toBeGreaterThan(0);
    expect(DEFAULT_QUALITY_POLICY.budgets.testFileLines.warn).toBeLessThan(
      DEFAULT_QUALITY_POLICY.budgets.testFileLines.error,
    );
    expect(DEFAULT_QUALITY_POLICY.budgets.maxNestingWarn).toBeGreaterThan(0);

    expect(DEFAULT_QUALITY_POLICY.classification.testGlobs).toContain('**/*.test.*');
    expect(DEFAULT_QUALITY_POLICY.classification.ignoreGlobs).toContain('dist/**');
    expect(DEFAULT_QUALITY_POLICY.zones).toEqual([]);
    expect(DEFAULT_QUALITY_POLICY.ratchets).toEqual({});
    expect(DEFAULT_QUALITY_POLICY.externalRatchets).toEqual([]);
    expect(DEFAULT_QUALITY_POLICY.agentGuardrails).toEqual({
      blockOversizedGrowth: true,
      maxOversizedGrowthLines: 20,
      enforceDiffGuards: true,
      enforceRatchets: true,
    });
    expect(DEFAULT_QUALITY_RUNTIME_SETTINGS).toEqual({
      knipMode: 'cached',
      defaultWindow: '30d',
    });
  });

  // case: S-475.3
  it('compiles default diffGuards regexes that match unsafe directives and casts without false positives', () => {
    const tsIgnoreGuard = DEFAULT_QUALITY_POLICY.diffGuards.find((g) => g.id === 'no-ts-ignore');
    const asAnyGuard = DEFAULT_QUALITY_POLICY.diffGuards.find((g) => g.id === 'no-explicit-as-any');

    expect(tsIgnoreGuard?.enabled).toBe(true);
    expect(tsIgnoreGuard?.isRegex).toBe(true);
    expect(asAnyGuard?.enabled).toBe(true);
    expect(asAnyGuard?.isRegex).toBe(true);

    const tsIgnoreRe = new RegExp(tsIgnoreGuard!.pattern);
    expect(tsIgnoreRe.test(`  // ${TS_IGNORE_TOKEN} legacy call`)).toBe(true);
    expect(tsIgnoreRe.test(`/* ${TS_IGNORE_TOKEN} */`)).toBe(true);
    expect(tsIgnoreRe.test(`  // ${TS_EXPECT_ERROR_TOKEN} intentional invalid input`)).toBe(false);
    expect(tsIgnoreRe.test(`const label = "${TS_IGNORE_TOKEN}";`)).toBe(false);

    const asAnyRe = new RegExp(asAnyGuard!.pattern);
    expect(asAnyRe.test(`const out = payload ${AS_ANY_TOKEN};`)).toBe(true);
    expect(asAnyRe.test(`const first = (items[0]) ${AS_ANY_TOKEN};`)).toBe(true);
    expect(asAnyRe.test(`const nested = { ok: true } ${AS_ANY_TOKEN};`)).toBe(true);
    expect(asAnyRe.test('const msg = "has anyone checked";')).toBe(false);
    expect(asAnyRe.test('const alias = value as anything;')).toBe(false);
  });

  // case: S-475.7
  it('encodes standard IDs into /^[a-zA-Z0-9_-]+$/ slugs and matches raw IDs or slugs accurately', () => {
    const slugPattern = /^[a-zA-Z0-9_-]+$/;
    const samples = [
      ['budgets:prod-file-error', 'budgets--prod-file-error'],
      ['devkit:studio-standards', 'devkit--studio-standards'],
      [' custom/rule@v2! ', 'custom_rule_v2_'],
      ['   ', 'unknown-standard'],
    ] as const;

    for (const [raw, expected] of samples) {
      const encoded = encodeStandardRefId(raw);
      expect(encoded).toBe(expected);
      expect(encoded).toMatch(slugPattern);
    }

    expect(matchesStandardRefId('budgets:prod-file-error', 'budgets:prod-file-error')).toBe(true);
    expect(matchesStandardRefId('budgets:prod-file-error', '  budgets--prod-file-error  ')).toBe(true);
    expect(matchesStandardRefId('budgets:prod-file-error', 'budgets:test-file-error')).toBe(false);
    expect(matchesStandardRefId('budgets:prod-file-error', '   ')).toBe(false);
  });
});
