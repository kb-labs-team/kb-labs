import { PassThrough, Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  promptMaskedInput,
  readAllStdin,
  readRecoveryInputs,
  readSecretInput,
} from '../auth-prompts.js';

function makeChunksStream(text: string): NodeJS.ReadableStream {
  return Readable.from([Buffer.from(text, 'utf-8')]);
}

function makeTtyPair() {
  const stdin = new PassThrough() as PassThrough & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
    rawModes: boolean[];
  };
  stdin.isTTY = true;
  stdin.rawModes = [];
  stdin.setRawMode = (mode: boolean) => {
    stdin.rawModes.push(mode);
  };

  let stderrOut = '';
  const stderr = new PassThrough();
  stderr.on('data', (chunk) => {
    stderrOut += chunk.toString('utf-8');
  });

  return { stdin, stderr, getStderr: () => stderrOut };
}

describe('auth-prompts', () => {
  it('reads all chunks from stdin including multi-chunk buffers', async () => {
    const token = `val-${randomBytes(4).toString('hex')}`;
    const stream = Readable.from([Buffer.from(token.slice(0, 4)), token.slice(4), '\n']);
    expect(await readAllStdin(stream)).toBe(`${token}\n`);
  });

  it('promptMaskedInput rejects immediately in non-TTY mode', async () => {
    const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
    stdin.isTTY = false;
    await expect(promptMaskedInput('Secret: ', { stdin, isTTY: false })).rejects.toThrow(
      /non-interactive terminal/i,
    );
  });

  it('promptMaskedInput captures masked input, handles backspace, and restores raw mode', async () => {
    const { stdin, stderr, getStderr } = makeTtyPair();
    const secret = `Sec!${randomBytes(3).toString('hex')}`;
    const promise = promptMaskedInput('Passphrase: ', { stdin, stderr, isTTY: true });

    stdin.write(secret.slice(0, 3));
    stdin.write('X\u007f');
    stdin.write(`${secret.slice(3)}\r`);

    await expect(promise).resolves.toBe(secret);
    expect(stdin.rawModes).toEqual([true, false]);
    expect(getStderr()).toBe('Passphrase: \n');
    expect(getStderr()).not.toContain(secret);
  });

  it('promptMaskedInput rejects on Ctrl-C and restores raw mode', async () => {
    const { stdin, stderr } = makeTtyPair();
    const promise = promptMaskedInput('Passphrase: ', { stdin, stderr, isTTY: true });
    stdin.write('abc\u0003');

    await expect(promise).rejects.toThrow('Prompt cancelled.');
    expect(stdin.rawModes).toEqual([true, false]);
  });

  it('readSecretInput reads from stdin, env, or fails fast in non-TTY mode', async () => {
    const sample = `Sample!${randomBytes(4).toString('hex')}`;

    const fromStdin = await readSecretInput({
      label: 'Passphrase',
      fromStdin: true,
      stdinHint: 'pipe stdin',
      io: { stdin: makeChunksStream(`  ${sample}\n`), isTTY: false },
    });
    expect(fromStdin).toEqual({ ok: true, value: sample });

    const emptyStdin = await readSecretInput({
      label: 'Passphrase',
      fromStdin: true,
      stdinHint: 'pipe stdin',
      io: { stdin: makeChunksStream('   \n'), isTTY: false },
    });
    expect(emptyStdin).toEqual({
      ok: false,
      message: 'Passphrase read from stdin was empty.',
      hint: 'pipe stdin',
    });

    const fromEnv = await readSecretInput({
      label: 'Passphrase',
      envValue: `  ${sample}  `,
      stdinHint: 'pipe stdin',
      io: { isTTY: false },
    });
    expect(fromEnv).toEqual({ ok: true, value: sample });

    const missing = await readSecretInput({
      label: 'Passphrase',
      stdinHint: 'pipe stdin',
      io: { isTTY: false },
    });
    expect(missing).toEqual({
      ok: false,
      message: 'Passphrase is required in non-interactive mode.',
      hint: 'pipe stdin',
    });
  });

  it('readSecretInput rejects empty TTY input', async () => {
    const { stdin, stderr } = makeTtyPair();
    const promise = readSecretInput({
      label: 'Passphrase',
      stdinHint: 'use --stdin',
      io: { stdin, stderr, isTTY: true },
    });
    stdin.write('   \n');

    await expect(promise).resolves.toEqual({
      ok: false,
      message: 'Passphrase cannot be empty.',
      hint: 'use --stdin',
    });
  });

  it('readRecoveryInputs parses exactly two lines when both stdin flags are set', async () => {
    const code = 'ABCD-EFGH-JKLM-2345';
    const nextValue = `Next!${randomBytes(4).toString('hex')}`;

    const ok = await readRecoveryInputs({
      codeFromStdin: true,
      passwordFromStdin: true,
      io: { stdin: makeChunksStream(`${code}\n${nextValue}\n`), isTTY: false },
    });
    expect(ok).toEqual({ ok: true, code, newPassword: nextValue });

    const wrongLineCount = await readRecoveryInputs({
      codeFromStdin: true,
      passwordFromStdin: true,
      io: { stdin: makeChunksStream(`${code}\n`), isTTY: false },
    });
    expect(wrongLineCount.ok).toBe(false);

    const blankLine = await readRecoveryInputs({
      codeFromStdin: true,
      passwordFromStdin: true,
      io: { stdin: makeChunksStream(`${code}\n   \n`), isTTY: false },
    });
    expect(blankLine.ok).toBe(false);
  });

  it('readRecoveryInputs combines single stdin flag with env fallback and fails fast without input', async () => {
    const code = 'WXYZ-2345-6789-ABCD';
    const nextValue = `Next!${randomBytes(4).toString('hex')}`;

    const combined = await readRecoveryInputs({
      codeFromStdin: true,
      envPassword: nextValue,
      io: { stdin: makeChunksStream(`${code}\n`), isTTY: false },
    });
    expect(combined).toEqual({ ok: true, code, newPassword: nextValue });

    const missingCode = await readRecoveryInputs({
      envPassword: nextValue,
      io: { isTTY: false },
    });
    expect(missingCode.ok).toBe(false);
    if (!missingCode.ok) {
      expect(missingCode.message).toMatch(/Recovery code is required/i);
    }

    const missingPass = await readRecoveryInputs({
      envCode: code,
      io: { isTTY: false },
    });
    expect(missingPass.ok).toBe(false);
    if (!missingPass.ok) {
      expect(missingPass.message).toMatch(/New password is required/i);
    }
  });
});
