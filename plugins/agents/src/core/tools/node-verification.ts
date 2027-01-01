import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { redactToolSecrets } from '../../contracts/tool-secrets.js';
import type { VerificationProfile } from './verification-profile.js';

const execute = promisify(execFile);

async function snapshot(root: string, files: string[]) {
  const sources = new Map<string, Buffer>();
  for (const file of files) {
    const path = join(root, file);
    if (await realpath(path) !== path) { throw new Error('Verification inputs must not be links.'); }
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024) {
        throw new Error('Select regular source files up to 512 KiB each.');
      }
      sources.set(file, await handle.readFile());
    } finally { await handle.close(); }
  }
  return sources;
}

// The project and user home are absent from this sandbox. Node permissions
// further restrict project reads to the selected files in the temporary copy.
function sandbox(directory: string) {
  const binary = JSON.stringify(process.execPath);
  return `(version 1)
(deny default)
(allow process-exec (literal ${binary}))
(allow sysctl-read process-info* file-read-metadata)
(allow file-read* (literal ${binary}) (subpath ${JSON.stringify(directory)})
  (subpath "/System/Library") (subpath "/usr/lib") (literal "/")
  (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/zero"))
(allow file-write* (literal "/dev/null"))`;
}

async function check(directory: string, inputs: Map<string, Buffer>, script: string, signal: AbortSignal) {
  const args = ['-p', sandbox(directory), process.execPath, '--permission', '--max-old-space-size=96'];
  for (const [file, body] of inputs) {
    const path = join(directory, file);
    await mkdir(dirname(path), {recursive: true});
    await writeFile(path, body, {flag: 'wx', mode: 0o400});
    args.push('--allow-fs-read=./' + file);
  }
  const { stdout, stderr } = await execute('/usr/bin/sandbox-exec', [...args, script], {
    cwd: directory, env: {}, signal, timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
  });
  return redactToolSecrets(stdout + stderr);
}

export async function openNodeVerification(root: string, selection: string, signal: AbortSignal): Promise<VerificationProfile> {
  signal.throwIfAborted();
  const files = selection.split(',');
  const script = files[0]!;
  if (process.platform !== 'darwin') { throw new Error('Offline Node checks require the macOS sandbox.'); }
  if (files.length > 16 || new Set(files.map(x => x.toLowerCase())).size !== files.length ||
      !/\.[cm]?js$/.test(script) || files.some(f => f.length > 240 ||
        !/^(?:[\w][\w.-]*\/)*[\w][\w.-]*\.(?:[cm]?js|json)$/.test(f))) {
    throw new Error('Select a relative Node script followed by up to 15 distinct JS or JSON source files.');
  }
  const workspace = await realpath(root);
  const original = (await snapshot(workspace, files)).get(script)!;
  const lifetime = new AbortController();
  const stop = AbortSignal.any([signal, lifetime.signal]);
  const name = 'verify_node';
  const active = new Set<Promise<unknown>>();
  async function run() {
    try {
      stop.throwIfAborted();
      const inputs = await snapshot(workspace, files);
      if (!original.equals(inputs.get(script)!)) { throw new Error('The selected check changed. Restore it before testing.'); }
      const directory = await mkdtemp('/private/tmp/kb-node-check-');
      try {
        const output = await check(directory, inputs, script, stop);
        const current = await snapshot(workspace, files);
        if (files.some(f => !inputs.get(f)!.equals(current.get(f)!))) {
          throw new Error('Verification inputs changed during execution. Check again.');
        }
        stop.throwIfAborted();
        return { success: true, output: output || 'Node script exited successfully.', metadata: { exitCode: 0 } };
      } finally { await rm(directory, {force: true, recursive: true}); }
    } catch (error) {
      const detail = error instanceof Error && 'stderr' in error && typeof error.stderr === 'string'
        ? redactToolSecrets(error.stderr).slice(0, 4000) : '';
      const reason = error instanceof Error && !('code' in error) ? error.message : 'Check script, inputs and sandbox availability.';
      return {success: false, error: stop.aborted ? 'Verification cancelled.' : 'Node check failed. ' + (detail || reason)};
    }
  }
  return {
    name, isolated: true,
    instructions: 'Run verify_node with {} alone after the last edit. It runs the fixed offline script ' +
      script + ' with only the selected inputs. Shell permission is separate. Report the observed result.',
    async close() { lifetime.abort(); await Promise.allSettled(active); },
    pack: {
      id: 'run-verification', namespace: 'verification', version: '1.0.0', priority: 100, conflictPolicy: 'error',
      tools: [{
        definition: { type: 'function', function: {
          name, description: 'Run the operator-selected offline Node script. Takes no arguments.',
          parameters: { type: 'object', properties: {} },
        } },
        verification: {hasEvidence: result => result.success && result.metadata?.exitCode === 0},
        capability: 'verification', readOnly: false, concurrencySafe: false,
        async execute(input) {
          if (Object.keys(input).length) { return {success: false, error: 'Use {} for the fixed selection.'}; }
          const work = run();
          active.add(work);
          try { return await work; } finally { active.delete(work); }
        },
      }],
    },
  };
}
