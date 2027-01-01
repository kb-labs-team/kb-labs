import { redactToolSecrets } from './tool-secrets.js';
import type { ToolEventMetadata } from './events.js';

// Shell output also reaches the CLI and Studio via metadata, outside the model's output guards.
export function cleanShellText(value: string): string {
  const plain = value
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '');
  return redactToolSecrets(plain)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[REDACTED]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(/\b(?:bearer|basic)\s+[\w+./=-]+/gi, '[REDACTED]')
    .replace(/((?:\b[\w-]{0,80}(?:token|password|passwd|secret|api[_-]?key|authorization|cookie))["']?\s*[:=]\s*|--(?:token|password|secret|api-key)\s+)(?:"[^"\n]*"|'[^'\n]*'|[^\s&,;]+)/gi, '$1[REDACTED]')
    .trim();
}

const diagnostic = /\b(?:fatal|[a-z]*error|unknown command|unknown flag|cannot|not found|permission denied|no such file|HTTP [45]\d\d)\b/i;
const legacyFailure = /^NON_ZERO_EXIT:\s*Command failed with exit code (-?\d+)/i;

/** Use the streams even when an older turn saved only a generic wrapper in output. */
export function shellFailure(toolName: string, output: unknown, metadata?: Pick<ToolEventMetadata, 'exitCode' | 'stdout' | 'stderr'>) {
  if (!/^(?:shell_exec|bash|shell|exec_command|run_command)$/i.test(toolName)) { return; }
  const legacy = typeof output === 'string' ? legacyFailure.exec(output) : null;
  const compact = typeof output === 'string' ? /^exit (\d+) · (.+)$/.exec(output) : null;
  const exitCode = metadata?.exitCode ?? Number(legacy?.[1] ?? compact?.[1]);
  if (!Number.isInteger(exitCode) || !exitCode || exitCode < 0) { return; }
  const stderr = cleanShellText(metadata?.stderr ?? (metadata?.stdout ? '' : compact?.[2] ?? ''));
  const stdout = cleanShellText(metadata?.stdout ?? '');
  if (!legacy && !stderr && !stdout && typeof output === 'string' && !output.startsWith('exit ')) { return; }
  // The installed CLI wraps the useful cause in a decorative error panel.
  const diagnosticLines = (stream: string) => stream.split('\n')
    .map(line => line.trim().replace(/^│\s*/, ''))
    .filter(line => line && !/^◆\s*Error$/i.test(line) && !/^└\s*✗$/.test(line));
  const errors = diagnosticLines(stderr);
  const lines = diagnosticLines(stdout);
  const dependency = /^(?:npm (?:error|ERR!) peer(?:Optional)? \S+ from |(?:×\s*)?Module not found: .*(?:resolve|find) )/i;
  const cause = errors.find(s => dependency.test(s)) ?? lines.find(s => dependency.test(s))
    ?? errors.find(s => diagnostic.test(s)) ?? lines.find(s => diagnostic.test(s))
    ?? errors.find(s => /\bfailed\b/i.test(s)) ?? lines.find(s => /\bfailed\b/i.test(s))
    ?? errors[0] ?? lines.at(-1) ?? 'No diagnostic output.';
  const stream = errors.includes(cause) ? errors : lines;
  // The runner can print DOM output and dependency frames before the call site.
  // Never borrow a location from the next failure.
  let location = '';
  for (const line of stream.slice(stream.indexOf(cause) + 1)) {
    if (/^(?:FAIL\b|⎯⎯)/.test(line)) { break; }
    const frame = /^❯\s+(?:\S+\s+)?([\w./-]+\.[cm]?[jt]sx?:\d+:\d+)$/.exec(line)?.[1];
    if (frame && !/(?:^|\/)node_modules\//.test(frame)) {
      location = ' · ' + frame;
      break;
    }
  }
  if (location.length > 160) { location = ' · …' + location.slice(-156); }
  const limit = 280 - location.length;
  const summary = (cause.length > limit ? cause.slice(0, limit - 1) + '…' : cause) + location;
  const details = [stderr, stdout !== stderr ? stdout : ''].filter(Boolean).join('\n\n') || summary;
  return { summary, details, exitCode, message: `exit ${exitCode} · ${summary}` };
}
