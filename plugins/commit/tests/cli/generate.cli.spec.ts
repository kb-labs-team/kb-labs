import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleGit } from 'simple-git';
import { AdapterCredentialsMissingError, AdapterUnavailableError } from '@kb-labs/sdk';
import { createCapturedUI, createTestContext, mockLLM } from '@kb-labs/sdk/testing';
import { hasPlan, loadPlan } from '../../src/core/index.js';
import type { GenerateFlags } from '../../src/contracts/flags.js';
import generateCommand from '../../src/cli/commands/generate.js';

function generateInput(flags: Partial<GenerateFlags> = {}): GenerateFlags {
  return { scope: 'root', json: false, 'allow-secrets': false, yes: false, ...flags };
}

const cleanups: Array<() => void> = [];
let repo: string;

async function initTempRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-commit-generate-cli-'));
  const git = simpleGit(dir);
  await git.init();
  await git.addConfig('user.name', 'Test User');
  await git.addConfig('user.email', 'test@example.com');
  await writeFile(join(dir, 'README.md'), '# fixture\n');
  await git.add('README.md');
  await git.commit('chore: initial commit');
  return dir;
}

function makeCtx(cwd: string, llm?: ReturnType<typeof mockLLM>) {
  const { ui, captured } = createCapturedUI();
  const { ctx, cleanup } = createTestContext({
    ui,
    cwd,
    host: 'cli',
    platform: llm ? { llm } : undefined,
  });
  cleanups.push(cleanup);
  return { ctx, captured };
}

beforeEach(async () => {
  repo = await initTempRepo();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await rm(repo, { recursive: true, force: true });
});

describe('commit:generate', () => {
  it('returns failure envelope when repository has no changes', async () => {
    const llm = mockLLM();
    const { ctx } = makeCtx(repo, llm);

    const result = await generateCommand.execute(ctx as never, generateInput({ json: true }));

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: 'No changes to commit' },
    });
    expect(llm.chatWithTools).not.toHaveBeenCalled();
  });

  it('generates and persists a real commit plan from git changes via LLM tool call', async () => {
    await writeFile(join(repo, 'service.ts'), 'export const run = () => 42;\n');
    const llm = mockLLM();
    vi.mocked(llm.chatWithTools!).mockResolvedValueOnce({
      content: '',
      toolCalls: [
        {
          id: 'call-1',
          name: 'generate_commit_plan',
          input: {
            needsMoreContext: false,
            requestedFiles: [],
            commits: [
              {
                id: 'c1',
                type: 'feat',
                scope: 'core',
                message: 'add service runner',
                files: ['service.ts'],
                releaseHint: 'minor',
                breaking: false,
                reasoning: {
                  newBehavior: true,
                  fixesBug: false,
                  internalOnly: false,
                  explanation: 'adds new exported function',
                  confidence: 0.95,
                },
              },
            ],
          },
        },
      ],
      usage: { promptTokens: 30, completionTokens: 20 },
      model: 'fixture-model',
    });

    const { ctx } = makeCtx(repo, llm);
    const result = await generateCommand.execute(ctx as never, generateInput({ json: true }));

    expect(result).toMatchObject({
      plan: {
        commits: [expect.objectContaining({ id: 'c1', type: 'feat', scope: 'core', message: 'add service runner' })],
      },
      planPath: expect.stringContaining('plan.json'),
    });
    expect(await hasPlan(repo, 'root')).toBe(true);
    const saved = await loadPlan(repo, 'root');
    expect(saved?.commits[0]?.files).toEqual(['service.ts']);
  });

  it('returns the typed adapter envelope in JSON mode when the LLM is unconfigured', async () => {
    await writeFile(join(repo, 'service.ts'), 'export const run = () => 1;\n');
    const llm = mockLLM();
    vi.mocked(llm.chatWithTools!).mockRejectedValueOnce(new AdapterUnavailableError('llm'));

    const { ctx } = makeCtx(repo, llm);
    const result = await generateCommand.execute(ctx as never, generateInput({ json: true }));

    if (!('ok' in result) || result.ok) throw new Error('Expected generate failure result');
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_ADAPTER_NOT_CONFIGURED',
        message: expect.stringContaining('not configured'),
        hint: expect.any(String),
        details: { service: 'llm' },
      },
    });
  });

  // case: S-054.5
  it('returns one typed missing OpenAI key envelope through the shared result boundary', async () => {
    await writeFile(join(repo, 'service.ts'), 'export const run = () => 1;\n');
    const llm = mockLLM();
    vi.mocked(llm.chatWithTools!).mockRejectedValueOnce(new AdapterCredentialsMissingError(
      'llm', 'OPENAI_API_KEY', 'platform.adapterOptions.llm.apiKey',
    ));

    const { ctx, captured } = makeCtx(repo, llm);
    const result = await generateCommand.execute(ctx as never, generateInput({ json: true }));

    if (!('ok' in result) || result.ok) throw new Error('Expected generate failure result');
    expect(captured.json).toHaveLength(0);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_ADAPTER_CREDENTIALS_MISSING',
        message: expect.stringContaining('OPENAI_API_KEY'),
        hint: expect.stringContaining("kb config set --scope platform platform.adapterOptions.llm.apiKey '${OPENAI_API_KEY}' --allow-missing-env"),
      },
    });
    expect(result.error?.hint).toContain('No request was sent');
    expect(captured.errors).toHaveLength(0);
    expect(captured.infos).toHaveLength(0);
  });

  // case: S-054.8
  it('returns a typed missing OpenAI key envelope in JSON mode when OpenAI is bound', async () => {
    await writeFile(join(repo, 'service.ts'), 'export const run = () => 1;\n');
    const llm = mockLLM();
    vi.mocked(llm.chatWithTools!).mockRejectedValueOnce(new AdapterCredentialsMissingError(
      'llm', 'OPENAI_API_KEY', 'platform.adapterOptions.llm.apiKey',
    ));

    const { ctx } = makeCtx(repo, llm);
    const result = await generateCommand.execute(ctx as never, generateInput({ json: true }));

    if (!('ok' in result) || result.ok) throw new Error('Expected generate failure result');
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_ADAPTER_CREDENTIALS_MISSING',
        message: expect.stringContaining('OPENAI_API_KEY'),
        hint: expect.stringContaining("kb config set --scope platform platform.adapterOptions.llm.apiKey '${OPENAI_API_KEY}' --allow-missing-env"),
      },
    });
    expect(result.error?.hint).toContain('No request was sent');
  });

  // case: S-051.5
  it('rethrows deserialized KB_ADAPTER_CREDENTIALS_MISSING errors across IPC without heuristic fallback', async () => {
    await writeFile(join(repo, 'service.ts'), 'export const run = () => 1;\n');
    const llm = mockLLM();
    const ipcDeserialized = Object.assign(
      new Error('Adapter "llm" is missing OPENAI_API_KEY. No request was sent.'),
      {
        name: 'ErrorEnvelopeError',
        code: 'KB_ADAPTER_CREDENTIALS_MISSING',
        envelope: {
          code: 'KB_ADAPTER_CREDENTIALS_MISSING',
          area: 'plugin',
          stage: 'run',
          severity: 'error',
          retryable: false,
          message: 'Adapter "llm" is missing OPENAI_API_KEY. No request was sent.',
          hint: "Run \"kb config set --scope platform platform.adapterOptions.llm.apiKey '${OPENAI_API_KEY}' --allow-missing-env\" and retry. No request was sent.",
          details: {
            service: 'llm',
            credential: 'OPENAI_API_KEY',
            path: 'platform.adapterOptions.llm.apiKey',
          },
          correlationId: 'ipc-creds-missing-1',
        },
      },
    );
    vi.mocked(llm.chatWithTools!).mockRejectedValueOnce(ipcDeserialized);

    const { ctx } = makeCtx(repo, llm);
    const result = await generateCommand.execute(ctx as never, generateInput({ json: true }));

    if (!('ok' in result) || result.ok) throw new Error('Expected generate failure result');
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_ADAPTER_CREDENTIALS_MISSING',
        message: 'Adapter "llm" is missing OPENAI_API_KEY. No request was sent.',
        correlationId: 'ipc-creds-missing-1',
      },
    });
  });
});
