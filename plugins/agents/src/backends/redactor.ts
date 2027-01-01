/**
 * Stateful streaming secret redactor with cross-chunk overlap (`S-413.4`).
 *
 * Buffers the trailing tail of incomplete text/lines so tokens split across
 * stdout/stderr chunk boundaries (e.g. `kbl_pat_` + `<rest>`) are redacted
 * before being emitted to events, logs, or traces.
 */

const REDACTED = '[REDACTED]';

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bkbl_(?:pat|app|host|enroll)_[A-Za-z0-9_-]{8,}\b/g,
  /\bkbrt_[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

export function redactSecrets(input: string): string {
  let output = input;
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    output = output.replace(pattern, (match) =>
      match.toLowerCase().startsWith('bearer ') ? `Bearer ${REDACTED}` : REDACTED,
    );
  }
  return output;
}

const PARTIAL_SECRET_TAIL_RE = /(?:^|[^A-Za-z0-9_])(?:kbl_(?:pat|app|host|enroll)_|kbrt_|sk-|gh[pousr]_|AKIA|eyJ)[A-Za-z0-9._~+/=-]*$/;
const BEARER_TAIL_RE = /(?:^|[^A-Za-z0-9_])Bearer\s+[A-Za-z0-9._~+/=-]*$/i;
const TOKEN_START_PREFIXES = [
  'kbl_pat_',
  'kbl_app_',
  'kbl_host_',
  'kbl_enroll_',
  'kbrt_',
  'sk-ant-',
  'sk-proj-',
  'sk-or-',
  'sk-',
  'ghp_',
  'gho_',
  'ghu_',
  'ghs_',
  'ghr_',
  'AKIA',
  'eyJ',
];

function hasPotentialSecretTail(text: string): boolean {
  if (PARTIAL_SECRET_TAIL_RE.test(text) || BEARER_TAIL_RE.test(text)) {
    return true;
  }
  const tailMatch = /(?:^|[^A-Za-z0-9_])([A-Za-z0-9._~+/=-]+)$/.exec(text);
  if (!tailMatch) { return false; }
  const tail = tailMatch[1]!;
  if (tail.length < 2) { return false; }
  if ('bearer'.startsWith(tail.toLowerCase())) { return true; }
  return TOKEN_START_PREFIXES.some((prefix) => prefix.startsWith(tail));
}

export class StreamingSecretRedactor {
  private pending = '';
  private readonly overlapChars: number;

  constructor(overlapChars = 256) {
    this.overlapChars = overlapChars;
  }

  /** Push a chunk and return fully redacted safe text ready for emission. */
  push(chunk: string): string {
    this.pending += chunk;
    const lastNewline = this.pending.lastIndexOf('\n');
    if (lastNewline >= 0) {
      const complete = this.pending.slice(0, lastNewline + 1);
      this.pending = this.pending.slice(lastNewline + 1);
      return redactSecrets(complete);
    }
    if (this.pending.length <= this.overlapChars) {
      return '';
    }
    // Redact the full pending buffer first so a secret spanning the cut boundary
    // is caught before emitting the prefix.
    const redacted = redactSecrets(this.pending);
    const emitLength = Math.max(0, redacted.length - this.overlapChars);
    const safePrefix = redacted.slice(0, emitLength);
    this.pending = redacted.slice(emitLength);
    return safePrefix;
  }

  /**
   * Flush buffered text on an interleaved mode/tool boundary when the tail
   * cannot be the prefix of a split secret. Preserves cross-chunk secret
   * redaction across `text -> thinking -> text` switches while keeping normal
   * prose strictly chronological.
   */
  flushIfSafe(): string {
    if (!this.pending) { return ''; }
    const redacted = redactSecrets(this.pending);
    if (hasPotentialSecretTail(redacted)) {
      this.pending = redacted;
      return '';
    }
    this.pending = '';
    return redacted;
  }

  /** Flush any remaining buffered text on stream close. */
  flush(): string {
    if (!this.pending) { return ''; }
    const out = redactSecrets(this.pending);
    this.pending = '';
    return out;
  }
}
