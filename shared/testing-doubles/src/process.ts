import { execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { TestServicesClient } from './client.js';
import type { ReadinessInfo, StartTestServicesPoolOptions } from './types.js';

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const MAX_STDERR_BUFFER = 8_192;

export interface TestServicesPool {
  controlUrl: string;
  adminToken: string;
  pid: number;
  client: TestServicesClient;
  stop: () => Promise<void>;
}

function walkUpForBinary(startDir: string): string | undefined {
  let current = resolve(startDir);
  const exeSuffix = process.platform === 'win32' ? '.exe' : '';
  const rel = join('tools', 'kb-testservices', `kb-testservices${exeSuffix}`);

  while (true) {
    const candidate = join(current, rel);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function walkUpForGoModule(startDir: string): string | undefined {
  let current = resolve(startDir);
  while (true) {
    const toolDir = join(current, 'tools', 'kb-testservices');
    if (existsSync(join(toolDir, 'go.mod'))) {
      return toolDir;
    }
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function newestGoSourceMtimeMs(toolDir: string): number {
  let newest = 0;

  const visit = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === 'node_modules') {
          continue;
        }
        visit(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      if (entry.name.endsWith('.go') || (dir === toolDir && entry.name === 'go.mod')) {
        const mtimeMs = statSync(fullPath).mtimeMs;
        if (mtimeMs > newest) {
          newest = mtimeMs;
        }
      }
    }
  };

  visit(toolDir);
  return newest;
}

function buildBinaryOnDemand(toolDir: string): string | undefined {
  const exeSuffix = process.platform === 'win32' ? '.exe' : '';
  const targetPath = join(toolDir, `kb-testservices${exeSuffix}`);
  const binaryExists = existsSync(targetPath);

  if (binaryExists) {
    const newestSrcMs = newestGoSourceMtimeMs(toolDir);
    const binaryMtimeMs = statSync(targetPath).mtimeMs;
    if (binaryMtimeMs >= newestSrcMs) {
      return targetPath;
    }
  }

  const tmpPath = join(
    toolDir,
    `kb-testservices.tmp.${process.pid}.${randomBytes(4).toString('hex')}${exeSuffix}`,
  );
  try {
    execFileSync('go', ['build', '-o', tmpPath, './cmd/kb-testservices'], {
      cwd: toolDir,
      env: { ...process.env, CGO_ENABLED: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    renameSync(tmpPath, targetPath);
    return targetPath;
  } catch (err) {
    rmSync(tmpPath, { force: true });
    if (binaryExists) {
      const errno = (err as NodeJS.ErrnoException)?.code;
      if (errno === 'ENOENT') {
        throw new Error(
          `Stale kb-testservices binary detected at ${targetPath}, and "go" was not found on PATH to rebuild it. Install Go or run \`make -C tools/kb-testservices build\`.`,
        );
      }
      const stderr = (err as { stderr?: Buffer })?.stderr?.toString('utf8').trim();
      const detail = stderr ? `\n${stderr}` : err instanceof Error ? `\n${err.message}` : '';
      throw new Error(`Failed to rebuild stale kb-testservices binary at ${targetPath}${detail}`);
    }
    return undefined;
  }
}

export function resolveTestServicesBinary(override?: string): string {
  if (override && override.trim().length > 0) {
    const resolved = resolve(override.trim());
    if (!existsSync(resolved)) {
      throw new Error(`kb-testservices binary not found at explicit path: ${resolved}`);
    }
    return resolved;
  }

  const envBin = process.env.KB_TESTSERVICES_BIN?.trim();
  if (envBin) {
    const resolved = resolve(envBin);
    if (!existsSync(resolved)) {
      throw new Error(`kb-testservices binary not found at KB_TESTSERVICES_BIN: ${resolved}`);
    }
    return resolved;
  }

  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const goToolDir = walkUpForGoModule(process.cwd()) ?? walkUpForGoModule(moduleDir);
  if (goToolDir) {
    const built = buildBinaryOnDemand(goToolDir);
    if (built) {
      return built;
    }
  }

  const fromCwd = walkUpForBinary(process.cwd());
  if (fromCwd) {
    return fromCwd;
  }
  const fromModule = walkUpForBinary(moduleDir);
  if (fromModule) {
    return fromModule;
  }

  throw new Error(
    'Unable to locate tools/kb-testservices/kb-testservices. Build it (`make -C tools/kb-testservices build`), ensure Go is on PATH, or set KB_TESTSERVICES_BIN.',
  );
}

function waitForExit(child: ChildProcessByStdio<null, Readable, Readable>, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolveExit) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolveExit(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolveExit(true);
    };
    child.once('exit', onExit);
  });
}

function appendCapped(current: string, chunk: Buffer): string {
  const combined = current + chunk.toString('utf8');
  if (combined.length <= MAX_STDERR_BUFFER) {
    return combined;
  }
  return combined.slice(combined.length - MAX_STDERR_BUFFER);
}

export async function startTestServicesPool(
  options: StartTestServicesPoolOptions = {},
): Promise<TestServicesPool> {
  const binaryPath = resolveTestServicesBinary(options.binaryPath);
  const listen = options.listen ?? '127.0.0.1:0';
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const spawnArgs = ['serve', '--listen', listen, ...(options.args ?? [])];

  const child = spawn(binaryPath, spawnArgs, {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuffer = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBuffer = appendCapped(stderrBuffer, chunk);
  });

  const stop = (() => {
    let stopPromise: Promise<void> | undefined;
    return () => {
      if (!stopPromise) {
        stopPromise = (async () => {
          if (child.exitCode !== null || child.signalCode !== null) {
            return;
          }
          child.kill('SIGTERM');
          const exited = await waitForExit(child, shutdownTimeoutMs);
          if (!exited && child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await waitForExit(child, 2_000);
          }
        })();
      }
      return stopPromise;
    };
  })();

  const readiness = await new Promise<ReadinessInfo>((resolveReady, rejectReady) => {
    let stdoutBuffer = '';
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onStdout);
      child.off('error', onError);
      child.off('exit', onExit);
    };

    const fail = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      void stop().finally(() => rejectReady(err));
    };

    const timer = setTimeout(() => {
      const stderrDetail = stderrBuffer.trim() ? `\nstderr:\n${stderrBuffer.trim()}` : '';
      fail(new Error(`Timed out after ${startupTimeoutMs}ms waiting for kb-testservices readiness${stderrDetail}`));
    }, startupTimeoutMs);

    const onError = (err: Error) => {
      fail(new Error(`Failed to spawn kb-testservices (${binaryPath}): ${err.message}`));
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const stderrDetail = stderrBuffer.trim() ? `\nstderr:\n${stderrBuffer.trim()}` : '';
      fail(new Error(`kb-testservices exited before readiness (code=${code}, signal=${signal})${stderrDetail}`));
    };

    const onStdout = (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      const newlineIndex = stdoutBuffer.indexOf('\n');
      if (newlineIndex === -1) {
        return;
      }
      const line = stdoutBuffer.slice(0, newlineIndex).trim();
      if (!line) {
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        return;
      }
      try {
        const parsed = JSON.parse(line) as ReadinessInfo;
        if (!parsed.controlUrl || !parsed.adminToken || typeof parsed.pid !== 'number') {
          throw new Error(`Invalid readiness payload: ${line}`);
        }
        settled = true;
        cleanup();
        resolveReady(parsed);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        fail(new Error(`Failed to parse kb-testservices readiness line: ${message}`));
      }
    };

    child.stdout.on('data', onStdout);
    child.once('error', onError);
    child.once('exit', onExit);
  });

  const client = new TestServicesClient({
    controlUrl: readiness.controlUrl,
    adminToken: readiness.adminToken,
  });

  return {
    controlUrl: readiness.controlUrl,
    adminToken: readiness.adminToken,
    pid: readiness.pid,
    client,
    stop,
  };
}
