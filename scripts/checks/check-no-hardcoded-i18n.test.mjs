import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkNoHardcodedI18n, scanFileForHardcodedI18n } from './check-no-hardcoded-i18n.mjs';

test('flags inline ru and locale === ru ternaries with Cyrillic UI strings', () => {
  const sample = [
    `const label = ru ? 'Выполнение и ноды' : 'Execution & Nodes';`,
    `const title = locale === 'ru' ? 'Пригласить участника' : 'Invite member';`,
    `const tag = locale === 'ru' ? 'ru-RU' : 'en-US';`,
    `// ru ? 'Комментарий' : 'Comment'`,
  ].join('\n');
  const issues = scanFileForHardcodedI18n(sample, 'studio/app/src/example.tsx');
  assert.equal(issues.length, 2);
  assert.equal(issues[0].line, 1);
  assert.equal(issues[1].line, 2);
});

test('ignores test files and allows pure locale-tag expressions', () => {
  assert.deepEqual(
    scanFileForHardcodedI18n(`const a = ru ? 'Тест' : 'Test';`, 'studio/app/src/__tests__/a.test.tsx'),
    [],
  );
  assert.deepEqual(
    scanFileForHardcodedI18n(`const fmt = new Intl.DateTimeFormat(locale === 'ru' ? 'ru-RU' : 'en-US');`, 'studio/app/src/a.tsx'),
    [],
  );
});

test('scans studio/ and plugins/*/src/studio/ and reports clean tree as zero issues', () => {
  const root = mkdtempSync(join(tmpdir(), 'kb-i18n-check-'));
  try {
    mkdirSync(join(root, 'studio/app/src'), { recursive: true });
    mkdirSync(join(root, 'plugins/demo/src/studio'), { recursive: true });
    writeFileSync(join(root, 'studio/app/src/ok.tsx'), `export const x = t('common.ok', undefined, 'OK');`);
    writeFileSync(join(root, 'plugins/demo/src/studio/bad.tsx'), `export const y = ru ? 'Привет' : 'Hello';`);
    const issues = checkNoHardcodedI18n(root);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].file, 'plugins/demo/src/studio/bad.tsx');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
