import type { Readable } from 'node:stream';

export interface PromptIO {
  readonly stdin?: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };
  readonly stderr?: NodeJS.WritableStream;
  readonly isTTY?: boolean;
}

export async function readAllStdin(
  stream: NodeJS.ReadableStream = process.stdin,
): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

export async function promptMaskedInput(
  label: string,
  io: PromptIO = {},
): Promise<string> {
  const stdin = io.stdin ?? process.stdin;
  const stderr = io.stderr ?? process.stderr;
  const isTTY = io.isTTY ?? Boolean((stdin as { isTTY?: boolean }).isTTY);

  if (!isTTY) {
    throw new Error(`Cannot prompt for ${label} in a non-interactive terminal.`);
  }

  return new Promise<string>((resolve, reject) => {
    let value = '';
    const canRaw = typeof stdin.setRawMode === 'function';

    const cleanup = () => {
      stdin.off('data', onData);
      if (canRaw) {
        stdin.setRawMode!(false);
      }
      if (typeof (stdin as Readable).pause === 'function') {
        (stdin as Readable).pause();
      }
    };

    const onData = (chunk: Buffer | string) => {
      const str = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          stderr.write('\n');
          resolve(value.trim());
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          stderr.write('\n');
          reject(new Error('Prompt cancelled.'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };

    stderr.write(label);
    if (canRaw) {
      stdin.setRawMode!(true);
    }
    if (typeof (stdin as Readable).resume === 'function') {
      (stdin as Readable).resume();
    }
    stdin.on('data', onData);
  });
}

/**
 * Resolve a single secret (e.g. password) from stdin flag, env var, or TTY prompt.
 * Fails immediately without hanging when running non-interactively without input.
 */
export async function readSecretInput(options: {
  label: string;
  fromStdin?: boolean;
  envValue?: string;
  stdinHint: string;
  io?: PromptIO;
}): Promise<{ ok: true; value: string } | { ok: false; message: string; hint: string }> {
  const io = options.io ?? {};
  const isTTY = io.isTTY ?? Boolean(((io.stdin ?? process.stdin) as { isTTY?: boolean }).isTTY);

  if (options.fromStdin) {
    const value = (await readAllStdin(io.stdin ?? process.stdin)).trim();
    if (!value) {
      return {
        ok: false,
        message: `${options.label} read from stdin was empty.`,
        hint: options.stdinHint,
      };
    }
    return { ok: true, value };
  }

  if (options.envValue?.trim()) {
    return { ok: true, value: options.envValue.trim() };
  }

  if (!isTTY) {
    return {
      ok: false,
      message: `${options.label} is required in non-interactive mode.`,
      hint: options.stdinHint,
    };
  }

  const value = await promptMaskedInput(`${options.label}: `, io);
  if (!value) {
    return {
      ok: false,
      message: `${options.label} cannot be empty.`,
      hint: options.stdinHint,
    };
  }
  return { ok: true, value };
}

/**
 * Resolve both recovery code and new password for `kb hub auth recover`.
 * Supports:
 *   - both `--code-stdin` and `--password-stdin`: single stdin read (line 1 = code, line 2 = password)
 *   - separate stdin flag + env override / TTY prompt
 *   - non-TTY fail-fast without hanging
 */
export async function readRecoveryInputs(options: {
  codeFromStdin?: boolean;
  passwordFromStdin?: boolean;
  envCode?: string;
  envPassword?: string;
  io?: PromptIO;
}): Promise<
  | { ok: true; code: string; newPassword: string }
  | { ok: false; message: string; hint: string }
> {
  const io = options.io ?? {};
  const stdinHint =
    'Pipe "<recovery-code>\\n<new-password>" with `--code-stdin --password-stdin`, or set KB_REGISTRY_RECOVERY_CODE and KB_REGISTRY_NEW_PASSWORD.';

  if (options.codeFromStdin && options.passwordFromStdin) {
    const raw = (await readAllStdin(io.stdin ?? process.stdin)).replace(/\r?\n$/, '');
    const lines = raw.split(/\r?\n/);
    if (lines.length !== 2) {
      return {
        ok: false,
        message: 'Expected exactly two lines on stdin: recovery code on line 1, new password on line 2.',
        hint: stdinHint,
      };
    }
    const code = lines[0]!.trim();
    const newPassword = lines[1]!.trim();
    if (!code || !newPassword) {
      return {
        ok: false,
        message: 'Both recovery code (line 1) and new password (line 2) must be non-empty.',
        hint: stdinHint,
      };
    }
    return { ok: true, code, newPassword };
  }

  const codeResult = await readSecretInput({
    label: 'Recovery code',
    fromStdin: options.codeFromStdin,
    envValue: options.envCode,
    stdinHint,
    io,
  });
  if (!codeResult.ok) {
    return codeResult;
  }

  const passwordResult = await readSecretInput({
    label: 'New password',
    fromStdin: options.passwordFromStdin,
    envValue: options.envPassword,
    stdinHint,
    io,
  });
  if (!passwordResult.ok) {
    return passwordResult;
  }

  return { ok: true, code: codeResult.value, newPassword: passwordResult.value };
}
