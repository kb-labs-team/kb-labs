import { PluginError, type ShellAPI } from '@kb-labs/sdk';
import type {
  DevkitRunOutput,
  DevkitCheckOutput,
  DevkitStatsOutput,
  DevkitStatusOutput,
  DevkitGateOutput,
} from '../../contracts/index.js';

export interface DevkitAdapterOptions {
  binaryPath: string;
  cwd: string;
  shell: ShellAPI;
  timeoutMs?: number;
}

export class NoDevkitTasksSelectedError extends Error {
  readonly code = 'KB_RUNTIME_INPUT_INVALID';

  constructor(tasks: string[], packages: string[]) {
    const scope = packages.length > 0 ? `packages ${packages.join(', ')}` : 'the selected workspace scope';
    const selected = tasks.includes('test') ? 'test task results' : 'DevKit task results';
    super(`No ${selected} were selected for ${scope} and tasks ${tasks.join(', ')}.`);
    this.name = 'NoDevkitTasksSelectedError';
  }
}

export class DevkitAdapter {
  private readonly bin: string;
  private readonly cwd: string;
  private readonly shell: ShellAPI;
  private readonly timeout: number;

  constructor(opts: DevkitAdapterOptions) {
    this.bin = opts.binaryPath;
    this.cwd = opts.cwd;
    this.shell = opts.shell;
    this.timeout = opts.timeoutMs ?? 600_000;
  }

  async run(tasks: string[], packages?: string): Promise<DevkitRunOutput> {
    if (tasks.length === 0) {throw new Error('DevkitAdapter.run: tasks must not be empty');}
    const packageSelector = packages?.trim();
    const packageNames = packageSelector ? packageSelector.split(',').map((name) => name.trim()) : [];
    if (packageSelector && packageNames.some((name) => !name)) {
      throw new Error('DevkitAdapter.run: packages must include at least one name per selector entry');
    }
    const packageArgs = packageNames.length > 0 ? ['--packages', packageNames.join(',')] : [];
    const response = await this.execute(['run', ...tasks, ...packageArgs]);
    const envelope = unwrapCliResponse(response.stdout, response.code, response.stderr, 'run');
    const data = envelope.data;
    if (!isRecord(data) || (data.results !== null && !Array.isArray(data.results)) || !isRecord(data.summary) || typeof data.elapsed !== 'string') {
      throw new Error('kb-devkit run returned an invalid result payload: expected elapsed, results, and summary.');
    }

    // Go encodes a nil task slice as null when nothing runs.
    const results = (data.results ?? []).map((value: unknown) => {
      if (!isRecord(value) || typeof value.Package !== 'string' || typeof value.Task !== 'string' || typeof value.OK !== 'boolean') {
        throw new Error('kb-devkit run returned an invalid task result.');
      }
      return {
        Package: value.Package,
        Task: value.Task,
        OK: value.OK,
        Cached: value.Cached === true,
        Elapsed: typeof value.Elapsed === 'number' ? value.Elapsed : 0,
        ExitCode: typeof value.ExitCode === 'number' ? value.ExitCode : (value.OK ? 0 : 1),
        Stdout: typeof value.Stdout === 'string' ? value.Stdout : '',
        Stderr: typeof value.Stderr === 'string' ? value.Stderr : '',
        Error: typeof value.Error === 'string' ? value.Error : '',
        ...(typeof value.logPath === 'string' ? { LogPath: value.logPath } : {}),
        ...(typeof value.logError === 'string' ? { LogError: value.logError } : {}),
        ...(typeof value.logDirectory === 'string' ? { LogDirectory: value.logDirectory } : {}),
      };
    });

    const summary = data.summary;
    const scheduled = numberOrZero(summary.scheduled ?? summary.total);
    const raw: DevkitRunOutput = {
      elapsed: data.elapsed,
      ok: envelope.ok,
      results,
      error: envelope.error,
      summary: {
        scheduled,
        total: scheduled,
        passed: numberOrZero(summary.passed),
        failed: numberOrZero(summary.failed),
        cached: numberOrZero(summary.cached),
        blocked: numberOrZero(summary.blocked),
        notAffected: numberOrZero(summary.notAffected),
        skippedManual: numberOrZero(summary.skippedManual),
        blockedTasks: Array.isArray(summary.blockedTasks) ? summary.blockedTasks.filter(isBlockedTask) : [],
      },
    };

    if (envelope.ok) {
      if (scheduled === undefined || scheduled <= 0) {
        throw new NoDevkitTasksSelectedError(tasks, packageNames);
      }
      const hasSelectedEvidence = tasks.every((task) => packageNames.length === 0
        ? results.some((item) => item.Task === task)
        : packageNames.every((packageName) => results.some((item) => item.Task === task && item.Package === packageName)));
      if (!hasSelectedEvidence) {throw new NoDevkitTasksSelectedError(tasks, packageNames);}
    }
    return raw;
  }

  async check(): Promise<DevkitCheckOutput> {
    return this.invoke<DevkitCheckOutput>(['check']);
  }

  async stats(): Promise<DevkitStatsOutput> {
    return this.invoke<DevkitStatsOutput>(['stats']);
  }

  async status(): Promise<DevkitStatusOutput> {
    return this.invoke<DevkitStatusOutput>(['status']);
  }

  async gate(): Promise<DevkitGateOutput> {
    return this.invoke<DevkitGateOutput>(['gate']);
  }

  async version(): Promise<string> {
    const result = await this.shell.exec(this.bin, ['--version'], {
      cwd: this.cwd,
      timeout: 5_000,
      throwOnError: false,
    });
    if (!result.ok) {
      throw new Error(
        `kb-devkit not found or not executable at "${this.bin}". ` +
        `Set QAPluginConfig.devkitPath or ensure kb-devkit is on PATH.`
      );
    }
    return result.stdout.trim();
  }

  private async invoke<T>(args: string[]): Promise<T> {
    const response = await this.execute(args);
    const envelope = unwrapCliResponse(response.stdout, response.code, response.stderr, args[0] ?? 'command');
    const data = envelope.data;
    if (!isRecord(data)) {
      throw new Error(`kb-devkit ${args[0]} returned an invalid JSON payload.`);
    }
    return { ...data, ok: envelope.ok, ...(envelope.error ? { error: envelope.error } : {}) } as T;
  }

  private async execute(args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
    const result = await this.shell.exec(this.bin, [...args, '--json'], {
      cwd: this.cwd,
      timeout: this.timeout,
      throwOnError: false,
    });

    if (!result.stdout.trim()) {
      throw new Error(
        `kb-devkit ${args[0]} failed (exit ${result.code}): ${result.stderr.slice(0, 500)}`
      );
    }

    return result;
  }
}

function unwrapCliResponse(stdout: string, code: number, stderr: string, command: string): { ok: boolean; data: unknown; error?: DevkitRunOutput['error'] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error(
      `kb-devkit ${command} produced non-JSON output (exit ${code}). stderr: ${stderr.slice(0, 300)}`
    );
  }
  if (!isRecord(parsed) || typeof parsed.ok !== 'boolean') {
    throw new Error(`kb-devkit ${command} returned an invalid CliKit response.`);
  }
  if (parsed.ok !== (code === 0)) {
    throw new Error(`kb-devkit ${command} returned ok:${parsed.ok} with exit ${code}; refusing to trust inconsistent output.`);
  }
  if (!parsed.ok && !('data' in parsed)) {
    const error = isRecord(parsed.error) ? parsed.error : undefined;
    const message = typeof error?.message === 'string' ? error.message : `kb-devkit ${command} failed (exit ${code}).`;
    const hint = typeof error?.hint === 'string' ? error.hint : undefined;
    const errorCode = typeof error?.code === 'string' ? error.code : 'KB_RUNTIME_COMMAND_FAILED';
    throw Object.assign(new PluginError(message, 'KB_RUNTIME_COMMAND_FAILED', undefined, hint), {
      code: errorCode,
      ...(error && isRecord(error.details) ? { details: error.details } : {}),
    });
  }
  if (!('data' in parsed)) {
    throw new Error(`kb-devkit ${command} response is missing data.`);
  }
  return {
    ok: parsed.ok,
    data: parsed.data,
    ...(isRecord(parsed.error) ? { error: parsed.error as DevkitRunOutput['error'] } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function isBlockedTask(value: unknown): value is NonNullable<DevkitRunOutput['summary']['blockedTasks']>[number] {
  return isRecord(value) && typeof value.package === 'string' && typeof value.task === 'string' &&
    typeof value.blockedByPackage === 'string' && typeof value.blockedByTask === 'string';
}
