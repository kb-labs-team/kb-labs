import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  defineCommand,
  useConfig,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import { PATHS, type E2eCaseResult, type QAPluginConfig } from '../../contracts/index.js';
import { FlakySnapshotStore, captureGit } from '../../core/index.js';
import type { QaE2eFlakyUpdateFlags } from './flags.js';

function collectShardCases(dir: string): E2eCaseResult[] {
  const cases: E2eCaseResult[] = [];
  if (!existsSync(dir)) {
    return cases;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = entry.isDirectory()
      ? join(dir, entry.name, 'flaky-report.json')
      : entry.name === 'flaky-report.json'
        ? join(dir, entry.name)
        : null;
    if (!file || !existsSync(file)) {
      continue;
    }
    try {
      cases.push(...(JSON.parse(readFileSync(file, 'utf8')) as E2eCaseResult[]));
    } catch {
      // Partial shard failure should not block valid shards.
    }
  }
  return cases;
}

async function runSync(
  ctx: PluginCommandContextV3,
  cwd: string,
  dataBranch: string,
): Promise<boolean> {
  const fetch = await ctx.api.shell.exec('git', ['fetch', 'origin', dataBranch], {
    cwd,
    throwOnError: false,
  });
  if (!fetch.ok) {
    return false;
  }
  const show = await ctx.api.shell.exec(
    'git',
    ['show', `origin/${dataBranch}:${PATHS.SNAPSHOTS_E2E_FLAKY}`],
    { cwd, throwOnError: false },
  );
  if (!show.ok) {
    return false;
  }
  const target = join(cwd, PATHS.SNAPSHOTS_E2E_FLAKY);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, show.stdout);
  return true;
}

export default defineCommand<unknown, CLIInput<QaE2eFlakyUpdateFlags>, unknown>({
  id: 'qa:e2e-flaky:update',
  description: 'Sync flaky E2E history from CI branch and/or ingest shard flaky-report.json files',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<QaE2eFlakyUpdateFlags>): Promise<CommandResult> {
      const { flags } = input;
      const config = await useConfig<QAPluginConfig>();
      const cwd = ctx.cwd ?? process.cwd();
      const dataBranch = config?.ci?.dataBranch ?? 'ci-data';
      const json = Boolean(flags.agent || flags.json);

      if (!flags.sync && !flags.ingest) {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_INPUT_INVALID',
            message: 'Specify `--sync` and/or `--ingest <dir>` to update flaky history.',
            hint: 'Use `kb qa e2e flaky list --json` for read-only inspection.',
          },
        };
      }

      if (flags['dry-run']) {
        const previewCases = flags.ingest ? collectShardCases(flags.ingest) : [];
        return {
          dryRun: true,
          syncRequested: Boolean(flags.sync),
          dataBranch,
          ingestDir: flags.ingest ?? null,
          discoveredCases: previewCases.length,
        };
      }

      if (flags.sync) {
        const synced = await runSync(ctx, cwd, dataBranch);
        if (!synced) {
          return {
            ok: false,
            error: {
              code: 'KB_RUNTIME_COMMAND_FAILED',
              message: 'Flaky report sync failed.',
              hint: `Check repository remote access to branch "${dataBranch}", then rerun \`kb qa e2e flaky update --sync\`.`,
            },
          };
        }
      }

      if (flags.ingest) {
        const cases = collectShardCases(flags.ingest);
        if (cases.length === 0) {
          return {
            ok: false,
            error: {
              code: 'KB_RUNTIME_INPUT_INVALID',
              message: `No flaky-report.json files were found under ${flags.ingest}.`,
              hint: 'Locate valid shard flaky-report.json files, then rerun `kb qa e2e flaky update --ingest <dir>`.',
            },
          };
        }
        const store = new FlakySnapshotStore(cwd, config?.historyMaxEntries);
        const git = await captureGit(ctx.api.shell, cwd);
        const snap = store.saveE2eFlaky(cases, 0, git);
        if (!json) {
          ctx.ui?.success?.(
            `Ingested ${cases.length} e2e case result(s) from ${flags.ingest} into flaky history`,
            {},
          );
        }
        return snap;
      }

      const result = { synced: true, dataBranch };
      if (!json) {
        ctx.ui?.success?.(`Synced flaky history from origin/${dataBranch}.`);
      }
      return result;
    },
  },
});
