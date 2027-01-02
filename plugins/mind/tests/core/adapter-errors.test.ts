import { describe, expect, it, vi } from 'vitest';
import type { ILLM, IVectorStore } from '../../src/core/services.js';
import { decompose } from '../../src/core/answer/decompose.js';
import { synthesizeAnswer } from '../../src/core/answer/answer.js';
import { vectorSearch } from '../../src/core/retrieval/vector.js';
import type { RankedChunk } from '../../src/core/retrieval/retrieve.js';

function makeForeignError(props: {
  name?: string;
  code?: string;
  envelope?: { code: string };
  message: string;
}): Error {
  const err = new Error(props.message) as Error & { code?: string; envelope?: { code: string } };
  if (props.name) { err.name = props.name; }
  if (props.code) { err.code = props.code; }
  if (props.envelope) { err.envelope = props.envelope; }
  return err;
}

const RANKED_CHUNKS: RankedChunk[] = [
  {
    chunk: {
      id: 'c1',
      path: 'src/index.ts',
      startLine: 1,
      endLine: 5,
      kind: 'code',
      text: 'export const ok = true;',
    },
    score: 0.9,
    matchedBy: 'bm25',
  },
];

describe('plugins/mind dual-package structural adapter error passthrough', () => {
  const cases = [
    { label: 'name AdapterUnavailableError', props: { name: 'AdapterUnavailableError', message: 'llm unavailable' } },
    { label: 'name AdapterCredentialsMissingError', props: { name: 'AdapterCredentialsMissingError', message: 'missing key' } },
    { label: 'code KB_ADAPTER_NOT_CONFIGURED', props: { code: 'KB_ADAPTER_NOT_CONFIGURED', message: 'not configured' } },
    { label: 'code KB_ADAPTER_CREDENTIALS_MISSING', props: { code: 'KB_ADAPTER_CREDENTIALS_MISSING', message: 'creds missing' } },
    { label: 'envelope.code KB_ADAPTER_NOT_CONFIGURED', props: { envelope: { code: 'KB_ADAPTER_NOT_CONFIGURED' }, message: 'env not configured' } },
    { label: 'envelope.code KB_ADAPTER_CREDENTIALS_MISSING', props: { envelope: { code: 'KB_ADAPTER_CREDENTIALS_MISSING' }, message: 'env creds missing' } },
  ];

  for (const { label, props } of cases) {
    it(`rethrows foreign Error matching ${label} across decompose, synthesizeAnswer, and vectorSearch`, async () => {
      const foreignErr = makeForeignError(props);
      const llm: ILLM = {
        complete: vi.fn().mockRejectedValue(foreignErr),
      };
      const vectorStore: IVectorStore = {
        count: vi.fn().mockRejectedValue(foreignErr),
        search: vi.fn().mockResolvedValue([]),
      } as unknown as IVectorStore;

      await expect(decompose('how does it work?', llm, 3)).rejects.toBe(foreignErr);
      await expect(synthesizeAnswer('how does it work?', RANKED_CHUNKS, llm, true)).rejects.toBe(foreignErr);
      await expect(vectorSearch('query', vectorStore, vi.fn(), 'default', 5)).rejects.toBe(foreignErr);
    });
  }

  it('still degrades gracefully on unrelated runtime errors', async () => {
    const transient = new Error('network timeout');
    const llm: ILLM = {
      complete: vi.fn().mockRejectedValue(transient),
    };

    await expect(decompose('how does it work?', llm, 3)).resolves.toEqual(['how does it work?']);
    await expect(synthesizeAnswer('how does it work?', RANKED_CHUNKS, llm, true)).resolves.toContain('Most relevant source:');
  });
});
