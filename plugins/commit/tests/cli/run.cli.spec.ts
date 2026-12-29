import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { simpleGit } from 'simple-git';
import { AdapterCredentialsMissingError, AdapterUnavailableError, type IConfig } from '@kb-labs/sdk';
import { createCapturedUI, createTestContext, mockCLIInput, mockLLM } from '@kb-labs/sdk/testing';
import { hasPlan } from '../../src/core/index.js';
import type { CommitFlags } from '../../src/contracts/flags.js';
import runCommand from '../../src/cli/commands/run.js';

function runInput(flags: Partial<CommitFlags> = {}) {
  return mockCLIInput<CommitFlags>({
    flags: {
      scope: 'root', json: false, 'dry-run': false, 'with-push': false, 'allow-secrets': false, yes: false, ...flags,
    },
  });
}

function makeConfig(rawConfig: Record<string, unknown>): IConfig {
  return {
    getConfig: async () => ({}),
    getRawConfig: async () => rawConfig,
  };
}

function makeToolLLM(files: string[], message = 'add login flow') {
  const llm = mockLLM();
  vi.mocked(llm.chatWithTools!).mockResolvedValue({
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
              scope: 'auth',
              message,
              files,
              releaseHint: 'minor',
              breaking: false,
              reasoning: {
                newBehavior: true,
                fixesBug: false,
                internalOnly: false,
                explanation: 'adds new user-facing behavior',
                confidence: 0.95,
              },
            },
          ],
        },
      },
    ],
    usage: { promptTokens: 20, completionTokens: 15 },
    model: 'fixture-model',
  });
  return llm;
}

const cleanups: Array<() => void> = [];
let repo: string;

async function initTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kb-commit-run-cli-'));
  const git = simpleGit(dir);
  await git.init();
  await git.addConfig('user.name', 'Test User');
  await git.addConfig('user.email', 'test@example.com');
  await writeFile(path.join(dir, 'README.md'), '# fixture\n');
  await git.add('README.md');
  await git.commit('chore: initial commit');
  return dir;
}

function makeRunContext(
  cwd: string,
  options: {
    llm?: ReturnType<typeof mockLLM>;
    rawConfig?: Record<string, unknown>;
    signal?: AbortSignal;
  } = {},
) {
  const { ui, captured } = createCapturedUI();
  const { ctx, cleanup } = createTestContext({
    ui,
    cwd,
    host: 'cli',
    signal: options.signal,
    platform: {
      ...(options.llm ? { llm: options.llm } : {}),
      config: makeConfig(options.rawConfig ?? { platform: { adapters: { llm: '@kb-labs/adapter-fixture' } } }),
    },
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

describe('commit:commit (run)', () => {
  // case: S-030.3
  it('does not apply a generated plan after the host execution is cancelled', async () => {
    await writeFile(path.join(repo, 'auth.ts'), 'export const auth = true;\n');
    const controller = new AbortController();
    const llm = mockLLM();
    vi.mocked(llm.chatWithTools!).mockImplementation(async () => {
      controller.abort(new Error('cancelled by caller'));
      return {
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
                  message: 'add auth file',
                  files: ['auth.ts'],
                  releaseHint: 'minor',
                  breaking: false,
                  reasoning: { newBehavior: true, fixesBug: false, internalOnly: false, explanation: 'test', confidence: 0.9 },
                },
              ],
            },
          },
        ],
        usage: { promptTokens: 10, completionTokens: 10 },
        model: 'fixture-model',
      };
    });

    const beforeHead = (await simpleGit(repo).revparse(['HEAD'])).trim();
    const { ctx } = makeRunContext(repo, { llm, signal: controller.signal });

    await expect(runCommand.execute(ctx as never, runInput())).rejects.toMatchObject({ name: 'AbortError' });
    expect((await simpleGit(repo).revparse(['HEAD'])).trim()).toBe(beforeHead);
    expect(await hasPlan(repo, 'root')).toBe(false);
  });

  it('CR-01: generates and applies commits against a real git repo', async () => {
    await writeFile(path.join(repo, 'auth.ts'), 'export const login = () => true;\n');
    const llm = makeToolLLM(['auth.ts']);
    const { ctx, captured } = makeRunContext(repo, { llm });

    const result = await runCommand.execute(ctx as never, runInput());

    expect(result).toMatchObject({ applied: true, pushed: false });
    expect(captured.success.length).toBeGreaterThan(0);
    const log = await simpleGit(repo).log();
    expect(log.latest?.message).toContain('feat(auth): add login flow');
    expect(await hasPlan(repo, 'root')).toBe(false);
  });

  // case: S-160.4
  it('CR-02: no changes — successful no-op result without calling LLM', async () => {
    const llm = makeToolLLM(['unused.ts']);
    const { ctx, captured } = makeRunContext(repo, { llm });

    const result = await runCommand.execute(ctx as never, runInput());

    expect(result).toMatchObject({ plan: { commits: [] }, applied: false, pushed: false, commits: [] });
    expect(captured.success[0]?.message).toContain('No changes to commit');
    expect(llm.chatWithTools).not.toHaveBeenCalled();
  });

  it('CR-04: --json outputs CommitRunOutput with real commit metadata', async () => {
    await writeFile(path.join(repo, 'feature.ts'), 'export const x = 1;\n');
    const llm = makeToolLLM(['feature.ts'], 'add feature module');
    const { ctx } = makeRunContext(repo, { llm });

    const result = await runCommand.execute(ctx as never, runInput({ json: true }));

    expect(result).toMatchObject({
      applied: true,
      pushed: false,
      commits: [expect.objectContaining({ id: 'c1', sha: expect.stringMatching(/^[0-9a-f]{7,}$/) })],
    });
  });

  it('CR-05: --dry-run returns a preview without changing HEAD, index, or working tree', async () => {
    await writeFile(path.join(repo, 'tracked.txt'), 'staged change\n');
    execFileSync('git', ['-C', repo, 'add', 'tracked.txt']);
    await writeFile(path.join(repo, 'tracked.txt'), 'working tree change\n');
    await mkdir(path.join(repo, 'untracked-dir'));
    await writeFile(path.join(repo, 'untracked-dir', 'new.txt'), 'untracked\n');

    const gitSnapshot = () => ({
      head: execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      index: execFileSync('git', ['-C', repo, 'diff', '--cached', '--binary'], { encoding: 'utf8' }),
      worktree: execFileSync('git', ['-C', repo, 'diff', '--binary'], { encoding: 'utf8' }),
      status: execFileSync('git', ['-C', repo, 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8' }),
    });
    const before = gitSnapshot();
    const llm = makeToolLLM(['tracked.txt', 'untracked-dir/new.txt']);
    const { ctx } = makeRunContext(repo, { llm });

    const result = await runCommand.execute(ctx as never, runInput({ 'dry-run': true, json: true }));

    expect(result).not.toHaveProperty('ok');
    expect(gitSnapshot()).toEqual(before);
    expect(await hasPlan(repo, 'root')).toBe(false);
    expect(result).toMatchObject({ applied: false, pushed: false, commits: [] });
  });

  it('CR-06: --dry-run with no changes returns an empty preview', async () => {
    const { ctx } = makeRunContext(repo, { llm: makeToolLLM(['unused.ts']) });

    const result = await runCommand.execute(ctx as never, runInput({ 'dry-run': true, json: true }));

    expect(result).toMatchObject({ plan: { commits: [] }, applied: false, pushed: false, commits: [] });
  });

  // case: S-160.2
  it('missing LLM adapter fails with the typed adapter error', async () => {
    await writeFile(path.join(repo, 'auth.ts'), 'export const auth = true;\n');
    const unavailableLlm = mockLLM();
    vi.mocked(unavailableLlm.complete).mockRejectedValue(new AdapterUnavailableError('llm'));
    vi.mocked(unavailableLlm.chatWithTools!).mockRejectedValue(new AdapterUnavailableError('llm'));
    const { ctx } = makeRunContext(repo, { llm: unavailableLlm, rawConfig: {} });

    await expect(runCommand.execute(ctx as never, runInput({ 'dry-run': true })))
      .rejects.toBeInstanceOf(AdapterUnavailableError);
  });

  // case: S-054.5
  it('propagates AdapterCredentialsMissingError from LLM adapter', async () => {
    await writeFile(path.join(repo, 'auth.ts'), 'export const auth = true;\n');
    const llm = mockLLM();
    vi.mocked(llm.chatWithTools!).mockRejectedValueOnce(new AdapterCredentialsMissingError(
      'llm', 'OPENAI_API_KEY', 'platform.adapterOptions.llm.apiKey',
    ));
    const { ctx } = makeRunContext(repo, {
      llm,
      rawConfig: { platform: { adapters: { llm: '@kb-labs/adapters-openai' } } },
    });

    await expect(runCommand.execute(ctx as never, runInput({ 'dry-run': true })))
      .rejects.toBeInstanceOf(AdapterCredentialsMissingError);
  });
});
