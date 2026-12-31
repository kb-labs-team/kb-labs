/**
 * @module @kb-labs/workflow-runtime/builtin-handlers/shell
 * Built-in shell execution handler for workflows
 *
 * Security features:
 * - Blocks dangerous commands (rm -rf /, fork bombs, etc.)
 * - Execution cancellation forwarded from the workflow execution boundary
 * - Environment variable isolation
 * - Working directory restrictions
 */

import { execaCommand } from 'execa';
import { captureProcessIdentity, captureProcessIdentitySync, type PluginContextV3 } from '@kb-labs/plugin-contracts';
import type { Writable } from 'node:stream';

/**
 * Commands that are always blocked (dangerous)
 */
const BLOCKED_COMMANDS = [
  'rm -rf /',
  'rm -rf /*',
  'mkfs',
  'dd if=',
  ':(){:|:&};:', // Fork bomb
  'chmod -R 777 /',
  'chown -R',
  '> /dev/sda',
  'mv /* ',
  'fdisk',
];

/** Cap on how much of a failed command's output gets attached to its log entry. */
const FAILURE_OUTPUT_TAIL_CHARS = 4000;

/** Cap on how much of a surfaced ::kb-output:: marker line gets attached — see `tail()`. */
const MARKER_LINE_MAX_CHARS = 2000;

/** Race an async registration boundary against cancellation without orphaning a late rejection. */
function waitForAbort<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {return task;}
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('Shell command execution aborted'));
    if (signal.aborted) {onAbort();}
    else {signal.addEventListener('abort', onAbort, { once: true });}
  });
  return Promise.race([task, aborted]).finally(() => {
    if (onAbort) {signal.removeEventListener('abort', onAbort);}
  });
}

/**
 * The last `::kb-output::`/`::kb-output:base64::` line in `text`, or null.
 * A `kb` command reports its real structured result on one of these lines
 * (e.g. `{"ok":false,"failed":["dist-exports"],...}`) — often followed by a
 * wrapper's own generic exit banner (pnpm's "[ELIFECYCLE] Command failed
 * with exit code 1."), which then becomes the literal last bytes of output.
 */
function lastOutputMarkerLine(text: string): string | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line !== undefined && (line.includes(OUTPUT_MARKER_B64) || line.includes(OUTPUT_MARKER))) {
      return line;
    }
  }
  return null;
}

/**
 * Batching for durable line persistence: the ring buffer's `maxSize` is a
 * fixed number of records shared across the entire daemon (not per run/step),
 * so one `ctx.platform.logger` call per output line would let a single
 * verbose step (e.g. a package install with thousands of lines) evict every
 * other run's recent logs from the hot tier. We accumulate lines and flush
 * as one logger call per window, keyed by whichever limit is hit first.
 */
const LOG_BATCH_MAX_LINES = 50;
const LOG_BATCH_MAX_MS = 500;

/**
 * Last N characters of `text`, prefixed with a marker when it was truncated.
 * Tail (not head) because the actionable error is almost always at the end —
 * a stack trace, an assertion failure, the final "Error:" line.
 *
 * Exception: a raw byte-count tail alone silently drops the one thing that
 * actually explains a failed `kb` command. A wrapper's generic exit banner
 * (pnpm's "[ELIFECYCLE] Command failed...") becomes the true last bytes of
 * output, while the command's own `::kb-output::` result — the whole reason
 * `runReleaseChecks` and friends exist — sits earlier in the stream and gets
 * discarded (observed live: a failed `release checks run` step logged only
 * "[ELIFECYCLE] Command failed with exit code 1." with the real
 * `{"ok":false,"failed":[...]}` payload truncated away). When a marker line
 * is present, surface it ahead of the raw tail instead of dropping it.
 */
export function tail(text: string, maxChars: number): string {
  if (text.length <= maxChars) {return text;}
  const rawTail = `…(truncated, showing last ${maxChars} of ${text.length} chars)\n${text.slice(-maxChars)}`;
  const markerLine = lastOutputMarkerLine(text);
  if (!markerLine || rawTail.includes(markerLine)) {return rawTail;}
  const markerSnippet = markerLine.length > MARKER_LINE_MAX_CHARS
    ? `${markerLine.slice(0, MARKER_LINE_MAX_CHARS)}…(marker line truncated, ${markerLine.length} chars total)`
    : markerLine;
  return `${markerSnippet}\n${rawTail}`;
}

/**
 * Accumulates output lines for one stream (stdout or stderr) and flushes them
 * as a single durable log write once `maxLines` lines have queued up or
 * `maxMs` has elapsed since the first unflushed line — whichever comes first.
 *
 * This is what makes per-line shell output durable without turning every
 * line into its own `ctx.platform.logger` call: the daemon's ring buffer is a
 * fixed number of records shared across the whole daemon, so one write per
 * line would let a single verbose step evict every other run's recent logs.
 */
export class LineBatcher {
  private buffer: Array<{ line: string; lineNo: number }> = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  public constructor(
    private readonly stream: 'stdout' | 'stderr',
    private readonly onFlush: (batch: { stream: 'stdout' | 'stderr'; fromLine: number; toLine: number; text: string }) => void,
    private readonly maxLines = LOG_BATCH_MAX_LINES,
    private readonly maxMs = LOG_BATCH_MAX_MS,
  ) {}

  public add(line: string, lineNo: number): void {
    this.buffer.push({ line, lineNo });
    if (this.buffer.length >= this.maxLines) {
      this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.maxMs);
    }
  }

  /** Flush whatever is buffered right now, regardless of size/time thresholds. */
  public flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.buffer.length === 0) {return;}
    const batch = this.buffer;
    this.buffer = [];
    this.onFlush({
      stream: this.stream,
      fromLine: batch[0]!.lineNo,
      toLine: batch[batch.length - 1]!.lineNo,
      text: batch.map((entry) => entry.line).join('\n'),
    });
  }
}

/**
 * Split string into chunks of specified size
 */
function chunkString(str: string, chunkSize: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < str.length; i += chunkSize) {
    chunks.push(str.slice(i, i + chunkSize));
  }
  return chunks;
}

/**
 * Shell handler input
 */
export interface ShellInput {
  /** Command to execute */
  command: string;

  /** Additional environment variables */
  env?: Record<string, string>;

  /** Require execution inside an isolated sandbox runner/environment. */
  sandboxRequired?: boolean;

  /** Retained for compatibility; a non-zero shell exit fails its workflow step. */
  throwOnError?: boolean;
}

/**
 * Shell handler output
 */
export interface ShellOutput {
  /** Standard output */
  stdout: string;

  /** Standard error */
  stderr: string;

  /** Exit code */
  exitCode: number;

  /** Whether command succeeded (exitCode === 0) */
  ok: boolean;
}

type ShellFailureOutput = Omit<ShellOutput, 'exitCode'> & { exitCode?: number };

function shellCommandFailure(output: ShellFailureOutput, signal?: string): Record<string, unknown> {
  const terminated = signal !== undefined;
  const { exitCode, stdout, stderr } = output;
  const hasExitCode = !terminated && typeof exitCode === 'number';
  return {
    stdout,
    stderr,
    ...(hasExitCode ? { exitCode } : {}),
    ok: false,
    error: {
      code: terminated ? 'WORKFLOW_SHELL_PROCESS_TERMINATED' : 'WORKFLOW_SHELL_COMMAND_FAILED',
      area: 'product',
      stage: 'run',
      severity: 'error',
      retryable: false,
      message: terminated
        ? `Shell process was terminated by ${signal}.`
        : `Shell command exited with code ${exitCode}.`,
      hint: 'Inspect the failed shell step logs for captured command output.',
      details: terminated ? { signal } : { exitCode: String(exitCode) },
    },
  };
}

/**
 * Plain-JSON output marker.
 *   echo '::kb-output::{"passed":true}'
 *
 * Only safe for values without embedded newlines, quotes, or control chars.
 * For multi-line text, binary data, or any value produced by a sub-command,
 * prefer the base64 variant below.
 */
const OUTPUT_MARKER = '::kb-output::';

/**
 * Base64-encoded JSON output marker — JSON-safe for any payload.
 *
 * Usage (shell):
 *   PAYLOAD=$(jq -cn --arg plan "$(cat /tmp/plan.md)" '{plan: $plan}' | base64 -w0)
 *   echo "::kb-output:base64::${PAYLOAD}"
 *
 * This handles multi-line text, special chars, and any binary-safe content.
 * The base64 string is decoded and JSON-parsed by the runtime.
 */
const OUTPUT_MARKER_B64 = '::kb-output:base64::';
const MAX_OUTPUT_MARKER_BYTES = 1024 * 1024;
const FORBIDDEN_OUTPUT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BLOCKED_SHELL_ENV_KEYS = new Set([
  'NODE_OPTIONS',
  'NODE_REPL_EXTERNAL_MODULE',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
  'IFS',
  'CDPATH',
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_ASKPASS',
  'GIT_EXEC_PATH',
  'GIT_EXTERNAL_DIFF',
  'LESSOPEN',
  'LESSCLOSE',
]);
const PLATFORM_MASTER_SECRET_ENV_PATTERN =
  /^(GATEWAY_INTERNAL_SECRET|KB_INTERNAL_SECRET|GATEWAY_JWT_SECRET|KB_AUTH_SECRET|KB_STATE_DAEMON_SECRET|KB_HOST_CONTROL_TOKEN|KB_REGISTRY_SIGNING_KEY|KB_PLATFORM_SOCKET_TOKEN|SOPS_AGE_KEY.*|.*_INTERNAL_SECRET)$/i;

function isBlockedShellEnvKey(key: string): boolean {
  return BLOCKED_SHELL_ENV_KEYS.has(key.toUpperCase()) || PLATFORM_MASTER_SECRET_ENV_PATTERN.test(key);
}

function stripDangerousObjectKeys(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripDangerousObjectKeys(item, depth + 1));
  }
  const clean: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_OUTPUT_KEYS.has(key)) {
      continue;
    }
    Object.defineProperty(clean, key, {
      value: stripDangerousObjectKeys(entry, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return clean;
}

function assignSafeOutputFields(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): void {
  for (const [key, value] of Object.entries(source)) {
    if (FORBIDDEN_OUTPUT_KEYS.has(key)) {
      continue;
    }
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
}

/**
 * Parse a single ::kb-output:: or ::kb-output:base64:: marker line into key-value pairs.
 *
 * Only line-anchored markers (at column 0, after stripping trailing CR) are accepted
 * so arbitrary log lines containing marker substrings cannot spoof structured outputs.
 */
export function parseOutputMarkerLine(line: string): Record<string, unknown> | null {
  const cleanLine = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (!cleanLine.startsWith(OUTPUT_MARKER_B64) && !cleanLine.startsWith(OUTPUT_MARKER)) {
    return null;
  }
  if (cleanLine.length > MAX_OUTPUT_MARKER_BYTES) {
    throw new Error(`::kb-output:: marker exceeds ${MAX_OUTPUT_MARKER_BYTES} bytes`);
  }

  // Base64-encoded variant — JSON-safe for any payload
  if (cleanLine.startsWith(OUTPUT_MARKER_B64)) {
    const raw = cleanLine.slice(OUTPUT_MARKER_B64.length).trim();
    let decoded: string;
    try {
      decoded = Buffer.from(raw, 'base64').toString('utf8');
    } catch {
      throw new Error(`::kb-output:base64:: payload is not valid base64`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoded);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`::kb-output:base64:: malformed JSON payload after decode: ${detail}`);
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return stripDangerousObjectKeys(parsed) as Record<string, unknown>;
    }
    throw new Error(`::kb-output:base64:: JSON must be an object, got ${Array.isArray(parsed) ? 'array' : typeof parsed}`);
  }

  // Plain-JSON variant — only safe for simple scalar values
  const raw = cleanLine.slice(OUTPUT_MARKER.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`::kb-output:: malformed JSON payload: ${detail}`);
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return stripDangerousObjectKeys(parsed) as Record<string, unknown>;
  }
  throw new Error(`::kb-output:: JSON must be an object, got ${Array.isArray(parsed) ? 'array' : typeof parsed}`);
}

/**
 * Extract structured outputs from shell stdout.
 *
 * Priority:
 * 1. ::kb-output:base64:: marker lines — JSON-safe, recommended for complex values
 * 2. ::kb-output:: marker lines — plain JSON, ok for simple scalars
 * 3. Entire stdout as JSON — fallback for backward compat (simple commands)
 *
 * Malformed markers emit a warning instead of silently dropping the output.
 * Logs and other stdout content are ignored for output purposes.
 * Reserved ShellOutput status fields (stdout, stderr, exitCode, ok) are never
 * overwritten by command stdout.
 */
export function mergeJsonOutputs(output: ShellOutput, warn?: (msg: string) => void): Record<string, unknown> {
  const base: Record<string, unknown> = { ...output };
  const trimmed = output.stdout.trim();
  if (!trimmed) {return base;}

  // Priority 1 + 2: Look for line-anchored ::kb-output:: or ::kb-output:base64:: marker lines
  const lines = output.stdout.split('\n');
  let foundMarker = false;
  for (const line of lines) {
    const cleanLine = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (!cleanLine.startsWith('::kb-output')) {continue;}
    foundMarker = true;
    try {
      const parsed = parseOutputMarkerLine(cleanLine);
      if (parsed) {
        assignSafeOutputFields(base, parsed);
      }
    } catch (err) {
      // Malformed marker — warn instead of silently dropping
      const msg = err instanceof Error ? err.message : String(err);
      warn?.(`Malformed ::kb-output:: marker (outputs not populated): ${msg}`);
    }
  }

  if (foundMarker) {
    base.stdout = output.stdout;
    base.stderr = output.stderr;
    base.exitCode = output.exitCode;
    base.ok = output.ok;
    return base;
  }

  // Priority 3: Fallback — entire stdout as JSON (backward compat)
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      assignSafeOutputFields(base, stripDangerousObjectKeys(parsed) as Record<string, unknown>);
    }
  } catch {
    // Not JSON — return as-is
  }

  base.stdout = output.stdout;
  base.stderr = output.stderr;
  base.exitCode = output.exitCode;
  base.ok = output.ok;
  return base;
}

/**
 * Built-in shell execution handler.
 *
 * Executes shell commands with safety checks and execution-boundary cancellation.
 *
 * @param ctx - Handler execution context
 * @param input - Shell command input
 * @returns Shell execution result
 * @throws Error if dangerous command detected or execution is cancelled
 */
async function shellHandler(
  ctx: PluginContextV3,
  input: ShellInput,
): Promise<Record<string, unknown>> {
  const { command, env = {} } = input;

  // Security: Check for dangerous commands
  const normalizedCommand = command.toLowerCase().trim();
  for (const blocked of BLOCKED_COMMANDS) {
    if (normalizedCommand.includes(blocked.toLowerCase())) {
      throw new Error(
        `Dangerous command blocked: "${blocked}". Command attempted: ${command.slice(0, 100)}`,
      );
    }
  }

  // Get working directory from context (workflow workspace)
  const cwd = ctx.cwd;

  // Strip dangerous loader/shell-injection env vars and platform master secrets
  const mergedEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (isBlockedShellEnvKey(key)) {
      ctx.platform.logger.warn('Blocked unsafe environment variable in builtin:shell', { key });
      continue;
    }
    mergedEnv[key] = value;
  }

  // Defense-in-depth fail-closed check: autonomous shell steps require an isolated sandbox runner
  if (
    (input.sandboxRequired === true || mergedEnv.KB_SANDBOX_REQUIRED === 'true') &&
    process.env.KB_ISOLATED_SANDBOX_RUNNER !== 'true'
  ) {
    ctx.platform.logger.error('Refusing builtin:shell execution without isolated sandbox runner', undefined, {
      sandboxRequired: input.sandboxRequired === true,
      envSandboxRequired: mergedEnv.KB_SANDBOX_REQUIRED === 'true',
    });
    return {
      stdout: '',
      stderr: '',
      exitCode: 1,
      ok: false,
      error: {
        code: 'WORKFLOW_SHELL_SANDBOX_REQUIRED',
        area: 'product',
        stage: 'run',
        severity: 'error',
        retryable: false,
        message:
          'Autonomous builtin:shell requires an isolated sandbox runner/environment and cannot execute on the workflow daemon host.',
        hint: 'Configure an isolated sandbox runner (KB_ISOLATED_SANDBOX_RUNNER=true) or isolated execution target environment.',
      },
    };
  }

  ctx.platform.logger.info('Executing shell command', {
    command: command.slice(0, 200),
    cwd,
  });

  try {
    // detached: true puts the subprocess in its own process group. On cancellation we kill
    // the entire group (process.kill(-pid, 'SIGKILL')), which takes down both the shell
    // and any children it spawned. Without this, SIGTERM reaches only the shell; child
    // processes (e.g. `sleep N`) inherit the pipe write-end and block await indefinitely.
    ctx.signal?.throwIfAborted();
    // Keep the process-group leader alive until its identity is durably registered.
    // On Darwin, identity capture invokes `ps` asynchronously; short commands could
    // otherwise exit before that subprocess reads their start time, leaving a running
    // workflow with neither a result nor an identity for cancellation cleanup.
    const waitsForRegistration = Boolean(ctx.onProcessStarted);
    const escapedCommand = command.replace(/'/g, "'\\''");
    const registrationCommand = waitsForRegistration
      ? 'IFS= read -r _kb_workflow_started <&3 || exit 1; exec 3<&-; '
      : '';
    const gatedCommand = waitsForRegistration
      ? `${registrationCommand}exec /bin/sh -c '${escapedCommand}'`
      : command;
    const proc = execaCommand(gatedCommand, {
      cwd,
      env: mergedEnv,
      extendEnv: false,
      shell: true,
      stdio: waitsForRegistration ? ['pipe', 'pipe', 'pipe', 'pipe'] : 'pipe',
      reject: false, // We handle exit codes ourselves
      detached: true,
    });

    const pid = proc.pid;
    let commandReleased = false;
    const killProcessGroup = () => {
      if (pid === undefined) {return;}
      try {
        process.kill(process.platform === 'darwin' || process.platform === 'linux' ? -pid : pid, 'SIGKILL');
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EPERM' && !commandReleased) {
          // Before releasing the gate, the shell has no children; direct-PID
          // termination is sufficient if Darwin cannot signal its new group yet.
          process.kill(pid, 'SIGKILL');
          return;
        }
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') { throw error; }
      }
    };
    ctx.signal?.addEventListener('abort', killProcessGroup, { once: true });
    if (ctx.signal?.aborted) {killProcessGroup();}
    const registrationGate = waitsForRegistration
      ? (proc.stdio as unknown as Array<Writable | null>)[3]
      : undefined;
    let registrationGateError: Error | undefined;
    const onRegistrationGateError = (error: Error) => { registrationGateError = error; };
    registrationGate?.on('error', onRegistrationGateError);
    let processIdentity: Awaited<ReturnType<typeof captureProcessIdentity>> | undefined;
    if (ctx.onProcessStarted) {
      if (pid === undefined) {
        throw new Error('Shell process started without an OS process id');
      }
      if (process.platform === 'linux') {
        try {
          // Do not yield between spawn and reading /proc on Linux. Node/libuv can
          // reap child PIDs from the event loop, so synchronous capture preserves
          // the original identity even when the command exits immediately.
          processIdentity = captureProcessIdentitySync(pid);
        } catch (error) {
          killProcessGroup();
          await proc;
          ctx.signal?.removeEventListener('abort', killProcessGroup);
          registrationGate?.removeListener('error', onRegistrationGateError);
          throw error;
        }
      }
    }

    // Stream stdout/stderr line-by-line in real-time.
    // We consume the streams ourselves via 'data' events for live log streaming.
    // Because attaching a 'data' listener drains the stream, execa's result.stdout
    // will be empty — we must reconstruct the full output from collected chunks.
    let lineNo = 0;
    let stdoutBuf = '';
    let stderrBuf = '';
    let stdoutFull = '';
    let stderrFull = '';

    // Durable persistence for full per-line output, batched so a verbose step
    // (e.g. a package install emitting thousands of lines) doesn't blow away
    // the daemon's shared ring buffer with one record per line. This is
    // additive to the live 'log.line' event below, not a replacement for it.
    const onBatchFlush = (batch: { stream: 'stdout' | 'stderr'; fromLine: number; toLine: number; text: string }) => {
      const log = batch.stream === 'stderr' ? ctx.platform.logger.warn : ctx.platform.logger.info;
      log.call(ctx.platform.logger, `Shell output (${batch.stream})`, {
        stream: batch.stream,
        fromLine: batch.fromLine,
        toLine: batch.toLine,
        text: batch.text,
      });
    };
    const stdoutBatcher = new LineBatcher('stdout', onBatchFlush);
    const stderrBatcher = new LineBatcher('stderr', onBatchFlush);

    const emitLine = (stream: 'stdout' | 'stderr', line: string) => {
      lineNo++;
      // stderr is an output stream, not an exit-status signal. Several
      // perfectly successful tools (notably command discovery) deliberately
      // write diagnostics there. The step result is evaluated from exitCode;
      // keep stderr visible without turning every diagnostic line into an
      // error event.
      void ctx.api.events.emit('log.line', { stream, line, lineNo, level: stream === 'stderr' ? 'warn' : 'info' });
      (stream === 'stderr' ? stderrBatcher : stdoutBatcher).add(line, lineNo);
    };

    proc.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stdoutFull += text;
      stdoutBuf += text;
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {emitLine('stdout', line);}
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stderrFull += text;
      stderrBuf += text;
      const lines = stderrBuf.split('\n');
      stderrBuf = lines.pop() ?? '';
      for (const line of lines) {emitLine('stderr', line);}
    });

    if (ctx.onProcessStarted && pid !== undefined) {
      try {
        if (!registrationGate) {
          throw new Error('Shell process identity gate is unavailable');
        }
        // On non-Linux platforms capture can yield while the process is running;
        // attach the output listeners first so short commands remain observable.
        const capturedIdentity = processIdentity ?? await waitForAbort(captureProcessIdentity(pid), ctx.signal);
        if (!capturedIdentity) {
          throw new Error('Failed to capture shell process identity');
        }
        const identity = capturedIdentity;
        await waitForAbort(Promise.resolve(ctx.onProcessStarted(identity)), ctx.signal);
        // The extra descriptor is independent of stdin, so releasing the command
        // does not consume or close input intended for the workflow step itself.
        if (ctx.signal?.aborted) { ctx.signal.throwIfAborted(); }
        commandReleased = true;
        registrationGate?.end('registered\n');
      } catch (error) {
        killProcessGroup();
        // Keep ownership until the spawned shell and its children have exited.
        await proc;
        ctx.signal?.removeEventListener('abort', killProcessGroup);
        registrationGate?.removeListener('error', onRegistrationGateError);
        throw error;
      }
    }

    // The execution boundary owns the deadline. This handler only terminates
    // its process group when that boundary signals cancellation.
    const result = await proc;
    ctx.signal?.removeEventListener('abort', killProcessGroup);
    registrationGate?.removeListener('error', onRegistrationGateError);

    // Flush remaining buffered content
    if (stdoutBuf) {emitLine('stdout', stdoutBuf);}
    if (stderrBuf) {emitLine('stderr', stderrBuf);}

    // Flush any lines still waiting on the batch window/size threshold —
    // without this, the tail of a step's output (fewer than maxLines lines,
    // flushed less than maxMs ago) would never reach durable storage.
    stdoutBatcher.flush();
    stderrBatcher.flush();

    if (ctx.signal?.aborted) { throw new Error('Shell command execution aborted'); }

    const processSignal = result.signal ?? undefined;
    const rawExitCode = typeof result.exitCode === 'number' ? result.exitCode : undefined;
    const exitCode = rawExitCode ?? 1;
    const stdout = stdoutFull || result.stdout;
    const stderr = stderrFull || result.stderr;
    if (registrationGateError && processSignal === undefined) {
      return {
        ok: false,
        error: {
          code: 'WORKFLOW_SHELL_PROCESS_START_FAILED',
          area: 'product',
          stage: 'run',
          severity: 'error',
          retryable: false,
          message: 'Shell command could not be released after its process identity was registered.',
          hint: 'Retry the workflow after checking local shell execution.',
          details: { reason: 'process_registration_channel_closed' },
        },
        stdout,
        stderr,
        exitCode,
      };
    }
    const succeeded = result.failed !== true && processSignal === undefined && rawExitCode === 0;

    if (succeeded) {
      const output: ShellOutput = {
        // Use our accumulated buffers — result.stdout/stderr are empty because
        // we consumed the streams via 'data' listeners above.
        stdout,
        stderr,
        exitCode: 0,
        ok: true,
      };
      ctx.platform.logger.info('Shell command completed successfully', {
        exitCode: output.exitCode,
        stdoutLines: output.stdout.split('\n').length,
      });
      return mergeJsonOutputs(output, (msg) => ctx.platform.logger.warn(`[shell] ${msg}`));
    }

    // Attach the actual output, not just its shape — this is the log entry
    // that shows up in `kb workflow runs logs`, and it used to carry only
    // exitCode + a line count. Debugging a failed step meant re-running the
    // command outside the workflow just to see why it failed.
    ctx.platform.logger.warn('Shell command failed', {
      ...(processSignal !== undefined ? { signal: processSignal } : { exitCode }),
      stderrLines: stderr.split('\n').length,
      stderrTail: tail(stderr, FAILURE_OUTPUT_TAIL_CHARS),
      stdoutTail: tail(stdout, FAILURE_OUTPUT_TAIL_CHARS),
    });

    return shellCommandFailure(
      {
        stdout,
        stderr,
        exitCode: processSignal !== undefined ? rawExitCode : exitCode,
        ok: false,
      },
      processSignal,
    );
  } catch (error) {
    // Handle execution error
    if (error && typeof error === 'object' && 'exitCode' in error) {
      const execError = error as { exitCode?: number; stdout?: string; stderr?: string; signal?: string };
      const signal = typeof execError.signal === 'string' && execError.signal.length > 0 ? execError.signal : undefined;
      const rawExitCode = typeof execError.exitCode === 'number' ? execError.exitCode : undefined;
      const exitCode = signal !== undefined ? rawExitCode : (rawExitCode ?? 1);
      const output: ShellFailureOutput = {
        stdout: execError.stdout ?? '',
        stderr: execError.stderr ?? '',
        exitCode,
        ok: false,
      };

      ctx.platform.logger.error('Shell command execution failed', undefined, {
        ...(signal !== undefined ? { signal } : { exitCode }),
        stderr: output.stderr.slice(0, 500),
      });

      return shellCommandFailure(output, signal);
    }

    throw error;
  }
}

// Export handler in format expected by ExecutionBackend
export default {
  execute: shellHandler,
};
