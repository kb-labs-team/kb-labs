import { afterEach, expect, it, vi } from 'vitest';
import { assessToolRisk } from '../../src/core/tools/tool-policy-runtime.js';

const llm = vi.hoisted(() => ({ chatWithTools: vi.fn(), complete: vi.fn() }));
vi.mock('@kb-labs/sdk', () => ({ useLLM: () => llm }));
afterEach(() => vi.resetAllMocks());

const input = { name: 'shell_exec', capability: 'shell', readOnly: false, input: { command: 'git status --short' } };
const low = { name: 'assess_tool_risk', input: { risk: 'low' } };

// case: S-369.4
it.each([[], [low, low], [{ ...low, name: 'other' }], [{ ...low, input: { risk: 'maybe' } }],
  [{ ...low, input: { risk: 'low', extra: true } }], [{ ...low, input: '{"risk":"low"}' }]])(
  'rejects ambiguous or invalid native results and records cost %#', async (...calls) => {
    llm.chatWithTools.mockResolvedValue({ content: '{"risk":"low"}', toolCalls: calls,
      usage: { promptTokens: 7, completionTokens: 2 }, costUsd: 0.01 });
    expect(await assessToolRisk(input)).toMatchObject({ risk: 'invalid', tokens: 9, costUsd: 0.01 });
    expect(llm.complete).not.toHaveBeenCalled();
  });
