/**
 * Stateful streaming secret redactor with cross-chunk overlap (`S-411.4`).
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

  /** Flush any remaining buffered text on stream close. */
  flush(): string {
    if (!this.pending) { return ''; }
    const out = redactSecrets(this.pending);
    this.pending = '';
    return out;
  }
}
