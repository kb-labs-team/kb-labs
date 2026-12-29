import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveEffectiveQAConfig, sha256Hex, stripJsonComments } from '../../src/core/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveEffectiveQAConfig & stripJsonComments', () => {
  // case: S-468.4
  it('strips line and block JSONC comments without altering URLs inside string literals', () => {
    const raw = [
      '{',
      '  // line comment',
      '  "url": "https://registry.kblabs.ru/*not-a-comment*/",',
      '  /* block comment */',
      '  "casesPath": "docs/qa/scenarios",',
      '}',
    ].join('\n');

    const parsed = JSON.parse(stripJsonComments(raw)) as { url: string; casesPath: string };
    expect(parsed.url).toBe('https://registry.kblabs.ru/*not-a-comment*/');
    expect(parsed.casesPath).toBe('docs/qa/scenarios');
    expect(sha256Hex('abc')).toHaveLength(64);
  });

  it('merges .kb/kb.config.jsonc plugins.qa with local override and computes order-independent policyDigest', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'qa-cfg-spec-'));
    tempDirs.push(cwd);
    mkdirSync(join(cwd, '.kb'), { recursive: true });
    writeFileSync(
      join(cwd, '.kb/kb.config.jsonc'),
      `{\n  // base QA config\n  "plugins": { "qa": { "casesPath": "docs/qa/custom", "defaultScope": "all" } }\n}\n`,
    );

    const resolved1 = resolveEffectiveQAConfig(cwd);
    expect(resolved1.config.casesPath).toBe('docs/qa/custom');
    expect(resolved1.config.defaultScope).toBe('all');
    expect(Object.keys(resolved1.config.profiles).sort()).toEqual([
      'local-linux',
      'local-macos',
      'secured-linux',
    ]);

    const resolved2 = resolveEffectiveQAConfig(cwd, {
      ...resolved1.config,
      defaultScope: 'release', // display preference does NOT alter policyDigest!
      attentionMode: 'off',
    });
    expect(resolved2.policyDigest).toBe(resolved1.policyDigest);
  });
});
