import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SystemPromptBuilder, clearSystemPromptCache } from '../../src/core/prompt/system-prompt-builder.js';

describe('Agents Studio i18n independence', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    clearSystemPromptCache();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // case: S-397.11
  it('keeps the agent system prompt language-matching directive independent of Russian Studio UI chrome', async () => {
    const workingDir = mkdtempSync(join(tmpdir(), 'kb-agents-i18n-'));
    tempDirs.push(workingDir);

    const builder = new SystemPromptBuilder();
    const prompt = await builder.build({
      workingDir,
      responseMode: 'auto',
      isSubAgent: false,
    });

    expect(prompt).toContain("Match the user's language.");
    expect(prompt).not.toMatch(/respond in russian|отвечай на русском/i);

    const ruDictPath = resolve(__dirname, '../../locales/ru.json');
    const ruDict = JSON.parse(readFileSync(ruDictPath, 'utf8')) as {
      schema: string;
      locale: string;
      ui: Record<string, string>;
    };
    expect(ruDict.schema).toBe('kb.plugin-i18n/1');
    expect(ruDict.locale).toBe('ru');
    expect(Object.keys(ruDict.ui).length).toBeGreaterThan(0);
    expect(ruDict.ui['page.title'] ?? ruDict.ui['workspace.title'] ?? ruDict.ui['empty.heading'] ?? Object.values(ruDict.ui).find((v) => /[А-Яа-яЁё]/.test(v))).toMatch(/[А-Яа-яЁё]/);
  });
});
