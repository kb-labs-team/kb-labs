import { describe, it, expect, beforeEach } from 'vitest';
import { AdapterUnavailableError } from '@kb-labs/sdk';
import { AgentResponseSchema, resolveMindConfig } from '@kb-labs/mind/contracts';
import { createMind, type Mind } from '../../../src/core/index.js';
import { makeTestWorkspace, makeScriptedLLM, type TestServices } from '../../../src/core/testing';

describe('mind.ask — agent answers (frozen agent-response-v1)', () => {
  let services: TestServices;
  let cwd: string;

  beforeEach(async () => {
    const ws = makeTestWorkspace({
      'src/auth.ts': 'export function login(user, password) { return authenticate(user, password); }',
      'src/cart.ts': 'export function addToCart(item) { cart.push(item); }',
    });
    services = ws.services;
    cwd = ws.cwd;
  });

  async function indexed(mind: Mind): Promise<Mind> {
    await mind.index({ indexId: 'code', scope: 'src/' });
    return mind;
  }

  it('returns a contract-valid response in instant mode (no LLM)', async () => {
    const mind = await indexed(createMind(services, resolveMindConfig({}), { cwd, now: () => 1000 }));
    const res = await mind.ask({ text: 'login authenticate user', indexId: 'code', mode: 'instant' });

    expect(() => AgentResponseSchema.parse(res)).not.toThrow();
    expect(res.meta.mode).toBe('instant');
    expect(res.meta.indexId).toBe('code');
    expect(typeof res.abstained).toBe('boolean');
    expect(res.sources.length).toBeGreaterThan(0);
    expect(res.sources[0]?.file).toBe('src/auth.ts');
    expect(res.sources[0]?.matchedBy).toBeDefined();
    expect(res.answer.length).toBeGreaterThan(0);
  });

  it('uses the LLM answer in auto mode when available', async () => {
    const llm = makeScriptedLLM('Login is handled by login() in src/auth.ts.');
    const mind = await indexed(createMind(makeServicesWithLLM(services, llm), resolveMindConfig({}), { cwd, now: () => 1000 }));
    const res = await mind.ask({ text: 'how does login work', indexId: 'code', mode: 'auto' });

    expect(res.answer).toContain('login()');
    expect(res.meta.mode).toBe('auto');
    expect(typeof res.abstained).toBe('boolean');
    expect(res.sources.length).toBeGreaterThan(0);
  });

  it('abstains gracefully on an empty index (low confidence, no sources)', async () => {
    const mind = createMind(services, resolveMindConfig({}), { cwd, now: () => 1000 });
    const res = await mind.ask({ text: 'anything', indexId: 'empty', mode: 'instant' });

    expect(() => AgentResponseSchema.parse(res)).not.toThrow();
    expect(res.sources).toEqual([]);
    expect(res.abstained).toBe(true);
  });

  it('records the query in feedback history', async () => {
    const recorded: Array<[string, number, string]> = [];
    const cache = {
      async zadd(key: string, score: number, member: string) {
        recorded.push([key, score, member]);
      },
      async zrangebyscore() {
        return [];
      },
      async get() {
        return null;
      },
      async set() {},
      async delete() {},
    } as unknown as TestServices['cache'];

    const mind = await indexed(
      createMind({ ...services, cache }, resolveMindConfig({}), { cwd, now: () => 4242 }),
    );
    await mind.ask({ text: 'login', indexId: 'code', mode: 'instant' });
    expect(recorded.some(([, , member]) => member === 'login')).toBe(true);
  });

  // case: S-016.6
  it('throws AdapterUnavailableError for llm on auto mode when llm is unbound while allowing index and status', async () => {
    const { llm: _unusedLlm, ...servicesWithoutLlm } = services;
    const mind = createMind(servicesWithoutLlm, resolveMindConfig({}), { cwd, now: () => 1000 });

    await expect(mind.index({ indexId: 'code', scope: 'src/' })).resolves.toMatchObject({
      indexId: 'code',
      filesIndexed: 2,
    });
    await expect(mind.status('code')).resolves.toMatchObject({
      healthy: true,
      indexes: [expect.objectContaining({ indexId: 'code', documents: 2 })],
    });
    await expect(mind.health()).resolves.toMatchObject({
      ok: true,
      llm: false,
    });

    let caught: unknown;
    try {
      await mind.ask({ text: 'how does login work', indexId: 'code', mode: 'auto' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AdapterUnavailableError);
    expect((caught as AdapterUnavailableError).slot).toBe('llm');
    expect((caught as AdapterUnavailableError).hint).toContain('kb marketplace bind llm');
  });

  // case: S-016.6
  it('rethrows AdapterUnavailableError from decompose and synthesizeAnswer instead of falling back', async () => {
    const failingLlm = {
      async complete() {
        throw new AdapterUnavailableError('llm', 'not-configured');
      },
      async *stream() {},
      getProtocolVersion: () => '1.0',
    };
    const mind = await indexed(createMind(makeServicesWithLLM(services, failingLlm), resolveMindConfig({}), { cwd, now: () => 1000 }));
    await expect(mind.ask({ text: 'how does login work', indexId: 'code', mode: 'auto' }))
      .rejects.toBeInstanceOf(AdapterUnavailableError);

    const { synthesizeAnswer } = await import('../../../src/core/answer/answer.js');
    await expect(
      synthesizeAnswer(
        'how does login work',
        [{ chunk: { id: 'c1', path: 'src/auth.ts', startLine: 1, endLine: 1, text: 'export function login() {}', kind: 'code', hash: 'h1', tokens: 5 }, score: 1, matchedBy: 'bm25' }],
        failingLlm,
        true,
      ),
    ).rejects.toBeInstanceOf(AdapterUnavailableError);
  });
});

// Helper: clone services with a specific LLM.
function makeServicesWithLLM(base: TestServices, llm: TestServices['llm']): TestServices {
  return { ...base, llm } as TestServices;
}
