import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(process.cwd(), '../..');

const loader = globSync('node_modules/.pnpm/tsx@*/node_modules/tsx/dist/loader.mjs', { cwd: root })[0];

function runProbe(body: string) {
  if (!loader) {throw new Error('tsx loader is required for the watchdog probe');}
  return spawnSync(process.execPath, ['--import', resolve(root, loader), '--input-type=module', '--eval', body], { cwd: root, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' });
}

describe('FactSheet extraction and protected entries', () => {
  // case: S-372.4
  it('finishes empty and malformed extraction without repeated calls', () => {
    const result = runProbe(`
      import { ContextMetaImpl } from './plugins/agents/src/core/core/run-context.ts';
      import { FactSheetMiddleware } from './plugins/agents/src/core/middleware/builtin/factsheet-middleware.ts';
      import { platformContext } from './core/plugin-contracts/dist/index.js';
      (async () => {
        let textCalls = 0;
        for (const raw of ['[]', ' []', '[bad']) {
          await platformContext.run({ llm: { complete: async () => { textCalls++; return {content: raw}; } } }, async () => {
            const middleware = new FactSheetMiddleware({ summarizationInterval: 1 });
            const ctx = { iteration: 1, abortSignal: new AbortController().signal, meta: new ContextMetaImpl(), messages: [{role:'assistant', content:'Inspect project'}], eventBus: {emit() {}} };
            await middleware.onStart(ctx);
            await middleware.afterIteration(ctx);
            await middleware.onStop(ctx, 'done');
          });
        }
        let calls = 0;
        await platformContext.run({ llm: {
          chatWithTools: async () => ({toolCalls: [{name:'extract_facts', input: {facts: []}}]}),
          complete: async () => { calls++; return {content:'[]'}; }
        } }, async () => {
          const middleware = new FactSheetMiddleware({ summarizationInterval: 1 });
          const ctx = { iteration: 1, abortSignal: new AbortController().signal, meta: new ContextMetaImpl(), messages: [{role:'assistant', content:'Inspect project'}], eventBus: {emit() {}} };
          await middleware.onStart(ctx);
          await middleware.afterIteration(ctx);
          await middleware.onStop(ctx, 'done');
        });
        console.log('text calls:', textCalls, 'fallback calls:', calls);
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('text calls: 3 fallback calls: 0');
  });

  // case: S-372.4
  it('retains protected corrections when count and token budgets are exceeded', () => {
    const result = runProbe(`
      import { FactSheet } from './plugins/agents/src/core/memory/fact-sheet.ts';
      const sheet = new FactSheet({maxEntries: 60, maxTokens: 1});
      for (let i = 0; i < 61; i++) {
        sheet.add({category:'correction', fact:'correction' + i, confidence:1, source:'user', iteration:i});
      }
      console.log('size:', sheet.size);
    `);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('size: 61');
  });
});

// case: S-372.5
it.each([
  ['The current production database owner is team orange', 'The current production database owner is team red'],
  ['Сейчас за релиз отвечает Алексей', 'Сейчас за релиз отвечает Елена'],
])('only confirms identical corrections for %s', async (first, second) => {
  const { FactSheet } = await import('../../src/core/memory/fact-sheet.js');
  const sheet = new FactSheet();
  const add = (fact: string, iteration: number, supersedes?: string) =>
    sheet.add({ category: 'correction', fact, iteration, source: 'user', confidence: 1, supersedes });
  const old = add(first, 1)!;
  add(second, 2);
  add(second, 3);
  expect(sheet.getAll().map(entry => [entry.fact, entry.confirmations])).toEqual([[second, 2], [first, 1]]);
  add(second, 4, old.entry.id);
  expect(sheet.getAll().map(entry => entry.fact)).toEqual([second]);
});
