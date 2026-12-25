import { StringDecoder } from 'node:string_decoder';

export type SensitiveTextRedactor = (text: string, secrets: readonly string[]) => string;

const defaultRedactor: SensitiveTextRedactor = (text, values) => [...values]
  .filter(Boolean)
  .sort((left, right) => right.length - left.length)
  .reduce((result, secret) => result.split(secret).join('[REDACTED]'), text);

function getSafePrefixLength(pending: string, secrets: readonly string[], flush: boolean): number {
  const carry = flush ? 0 : secrets.reduce((longest, secret) => {
    const limit = Math.min(Math.max(0, secret.length - 1), pending.length);
    for (let length = limit; length > longest; length -= 1) {
      if (pending.endsWith(secret.slice(0, length))) { return length; }
    }
    return longest;
  }, 0);
  let safeLength = pending.length - carry;
  if (!flush) {
    for (const secret of secrets) {
      if (!secret) { continue; }
      let index = pending.indexOf(secret);
      while (index !== -1) {
        if (index < safeLength && index + secret.length > safeLength) { safeLength = index; }
        index = pending.indexOf(secret, index + 1);
      }
    }
  }
  return safeLength;
}

export function redactSensitiveText(text: string, secrets: readonly string[]): string {
  return defaultRedactor(text, secrets);
}

export interface SensitiveTextStream {
  write(chunk: string | Uint8Array): string;
  flush(): string;
}

/** Redact complete values while holding a possible secret prefix across writes. */
export function createSensitiveTextStream(
  secrets: readonly string[],
  redact: SensitiveTextRedactor = defaultRedactor,
): SensitiveTextStream {
  let pending = '';
  const takeSafe = (flush: boolean): string => {
    const safeLength = getSafePrefixLength(pending, secrets, flush);
    if (!safeLength) { return ''; }
    const safe = pending.slice(0, safeLength);
    pending = pending.slice(safeLength);
    return redact(safe, secrets);
  };
  return {
    write(chunk) {
      pending += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return takeSafe(false);
    },
    flush() { return takeSafe(true); },
  };
}

export interface SensitiveStreamCapture {
  write(chunk: string | Uint8Array): void;
  flush(): void;
}

/** Redact secrets before splitting a stream into lines or carriage-return frames. */
export function createSensitiveStreamCapture(
  secrets: readonly string[],
  emit: (frame: string) => void,
  redact: SensitiveTextRedactor = defaultRedactor,
): SensitiveStreamCapture {
  const redactor = createSensitiveTextStream(secrets, redact);
  const splitFrames = (safe: string) => {
    for (const frame of safe.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split(/[\r\n]+/)) {
      if (frame.trim()) { emit(frame); }
    }
  };
  return {
    write(chunk) { splitFrames(redactor.write(chunk)); },
    flush() { splitFrames(redactor.flush()); },
  };
}

export const DEFAULT_MAX_LINE_BUFFER_BYTES = 16_384;

const CREDENTIAL_PATTERNS: ReadonlyArray<{ readonly regex: RegExp; readonly replacement: string }> = [
  { regex: /kbl_host_[A-Za-z0-9_-]{8,}/g, replacement: '[REDACTED:host-token]' },
  { regex: /kbl_enroll_[A-Za-z0-9_-]{8,}/g, replacement: '[REDACTED:enroll-token]' },
  { regex: /kbl_pat_[A-Za-z0-9_-]{8,}/g, replacement: '[REDACTED:pat]' },
  { regex: /kbl_app_[A-Za-z0-9_-]{8,}/g, replacement: '[REDACTED:app-token]' },
  { regex: /kbrt_[A-Za-z0-9_-]{8,}/g, replacement: '[REDACTED:runtime-token]' },
  { regex: /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, replacement: 'Bearer [REDACTED]' },
];

/** Strip ANSI CSI/OSC escape sequences and unsafe C0/C1 control characters (preserving `\t`). */
export function stripUnsafeControlChars(input: string): string {
  // Linear scan without catastrophic backtracking.
  const withoutAnsi = input
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  let out = '';
  for (let i = 0; i < withoutAnsi.length; i += 1) {
    const code = withoutAnsi.charCodeAt(i);
    if (
      code === 0x09 || // \t
      (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f))
    ) {
      out += withoutAnsi[i]!;
    }
  }
  return out;
}

/** Redact literal secrets and common KB Labs / Bearer credential patterns in linear time. */
export function redactLogText(text: string, secrets: readonly string[] = []): string {
  let result = secrets.length > 0 ? defaultRedactor(text, secrets) : text;
  for (const pattern of CREDENTIAL_PATTERNS) {
    result = result.replace(pattern.regex, pattern.replacement);
  }
  return result;
}

export interface BoundedRedactingLineCaptureOptions {
  /** Dynamic active secret list getter (safe for rotating tokens). */
  getSecrets?: () => readonly string[];
  /** Hard byte limit for an unterminated line before forced flush with truncation marker. @default 16384 */
  maxLineBytes?: number;
  /** Optional custom literal redactor. */
  redact?: SensitiveTextRedactor;
}

const MAX_CREDENTIAL_LOOKBEHIND = 512;
const CREDENTIAL_PREFIXES = ['kbl_host_', 'kbl_enroll_', 'kbl_pat_', 'kbl_app_', 'kbrt_', 'bearer '] as const;
const TRAILING_OPEN_CREDENTIAL_REGEX = /(kbl_host_|kbl_enroll_|kbl_pat_|kbl_app_|kbrt_|bearer\s+)[A-Za-z0-9._~+/-]*=*$/i;
const TOKEN_BODY_PREFIX_REGEX = /^[A-Za-z0-9._~+/-]+={0,2}/;

function findUtf8SafeEnd(text: string, maxBytes: number): number {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text.length;
  }
  let lo = 1;
  let hi = Math.min(text.length, maxBytes);
  let best = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  // Never split a UTF-16 surrogate pair.
  if (best < text.length && best > 1) {
    const code = text.charCodeAt(best - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      best -= 1;
    }
  }
  return Math.max(1, best);
}

function findPartialPrefixCarry(text: string, prefixes: readonly string[]): number {
  const lowerTail = text.slice(Math.max(0, text.length - 64)).toLowerCase();
  let best = 0;
  for (const prefix of prefixes) {
    const limit = Math.min(prefix.length - 1, lowerTail.length);
    for (let len = limit; len > best; len -= 1) {
      if (lowerTail.endsWith(prefix.slice(0, len))) {
        best = len;
      }
    }
  }
  return best;
}

function longestSecretPrefixOfSuffix(text: string, secret: string): number {
  const limit = Math.min(secret.length - 1, text.length);
  for (let len = limit; len >= 1; len -= 1) {
    if (text.endsWith(secret.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

function longestSharedPrefixOfSuffix(text: string, secrets: readonly string[]): number {
  let best = 0;
  for (const secret of secrets) {
    if (secret.length <= 1) {
      continue;
    }
    const len = longestSecretPrefixOfSuffix(text, secret);
    if (len > best) {
      best = len;
    }
  }
  return best;
}

/**
 * Bounded, chunk-boundary-safe redacting line capture for subprocess/container logs.
 * Prevents OOM on megabyte streams with or without newlines, decodes UTF-8 safely
 * via StringDecoder, computes UTF-8 byte bounds BEFORE lookbehind carry, maintains
 * cross-segment multi-pattern redaction state for oversized tokens AND arbitrary-length
 * overlapping configured literal secrets, and strips ANSI/control chars.
 */
export function createBoundedRedactingLineCapture(
  emit: (line: string) => void,
  options: BoundedRedactingLineCaptureOptions = {},
): SensitiveStreamCapture {
  const maxLineBytes = Math.max(256, options.maxLineBytes ?? DEFAULT_MAX_LINE_BUFFER_BYTES);
  const getSecrets = options.getSecrets ?? (() => []);
  const redactFn = options.redact ?? defaultRedactor;
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let suppressingTokenTail = false;
  // Tracks the exact unresolved prefix shared by one or more configured literal secrets,
  // plus the longest complete secret seen inside that prefix across chunk boundaries.
  let activeSecretPrefix = '';
  let activeBestCompleteLen = 0;

  const sanitizeAndEmit = (rawLine: string, truncated = false): void => {
    const secrets = getSecrets().filter(Boolean);
    const redacted = redactLogText(redactFn(rawLine, secrets), secrets);
    const clean = stripUnsafeControlChars(redacted);
    const finalLine = truncated ? `${clean} [truncated-line]` : clean;
    if (finalLine.trim().length > 0) {
      emit(finalLine);
    }
  };

  const emitBoundedText = (text: string, truncated: boolean): void => {
    let rest = text;
    while (rest.length > 0) {
      const nlIdx = rest.search(/[\r\n]/);
      if (nlIdx !== -1 && Buffer.byteLength(rest.slice(0, nlIdx), 'utf8') <= maxLineBytes) {
        const line = rest.slice(0, nlIdx);
        rest = rest.slice(nlIdx + 1);
        if (line.length > 0) {
          sanitizeAndEmit(line, false);
        }
        continue;
      }
      const end = findUtf8SafeEnd(rest, maxLineBytes);
      sanitizeAndEmit(rest.slice(0, end), truncated || end < rest.length);
      rest = rest.slice(end);
    }
  };

  const drain = (forceFlush: boolean): void => {
    const secrets = getSecrets().filter(Boolean);
    while (pending.length > 0 || (forceFlush && activeSecretPrefix.length > 0)) {
      if (activeSecretPrefix.length > 0) {
        const secretSet = new Set(secrets);
        if (secretSet.has(activeSecretPrefix) && activeSecretPrefix.length > activeBestCompleteLen) {
          activeBestCompleteLen = activeSecretPrefix.length;
        }
        const viable = secrets.filter(
          (s) => s.length > activeSecretPrefix.length && s.startsWith(activeSecretPrefix),
        );
        if (viable.length === 0) {
          if (activeBestCompleteLen > 0) {
            const tailAfterSecret = activeSecretPrefix.slice(activeBestCompleteLen);
            activeSecretPrefix = '';
            activeBestCompleteLen = 0;
            pending = `[REDACTED]${tailAfterSecret}${pending}`;
            continue;
          }
          const released = activeSecretPrefix;
          activeSecretPrefix = '';
          activeBestCompleteLen = 0;
          emitBoundedText(released, pending.length > 0);
          continue;
        }
        if (pending.length === 0) {
          if (!forceFlush) {
            return;
          }
          if (activeBestCompleteLen > 0) {
            const tailAfterSecret = activeSecretPrefix.slice(activeBestCompleteLen);
            activeSecretPrefix = '';
            activeBestCompleteLen = 0;
            pending = `[REDACTED]${tailAfterSecret}`;
            continue;
          }
          const released = activeSecretPrefix;
          activeSecretPrefix = '';
          activeBestCompleteLen = 0;
          emitBoundedText(released, false);
          break;
        }

        // Advance as long as at least one viable secret matches the next character.
        // Persist `activeBestCompleteLen` across chunk boundaries so divergence or EOF
        // on a later write always redacts the longest completed strict-prefix secret.
        let pos = 0;
        let buffer = activeSecretPrefix;
        let matchedExact = false;
        let diverged = false;
        while (pos < pending.length) {
          const next = buffer + pending[pos]!;
          const isExact = secretSet.has(next);
          const hasLonger = secrets.some((s) => s.length > next.length && s.startsWith(next));
          if (isExact) {
            if (next.length > activeBestCompleteLen) {
              activeBestCompleteLen = next.length;
            }
            if (!hasLonger) {
              buffer = next;
              pos += 1;
              matchedExact = true;
              break;
            }
          }
          if (hasLonger) {
            buffer = next;
            pos += 1;
            continue;
          }
          // Neither exact nor a prefix of any longer secret: diverge.
          if (activeBestCompleteLen > 0) {
            matchedExact = true;
            break;
          }
          diverged = true;
          pos += 1;
          buffer = next;
          break;
        }

        pending = pending.slice(pos);
        if (matchedExact || (activeBestCompleteLen > 0 && (diverged || forceFlush))) {
          const tailAfterSecret = buffer.slice(activeBestCompleteLen);
          activeSecretPrefix = '';
          activeBestCompleteLen = 0;
          pending = `[REDACTED]${tailAfterSecret}${pending}`;
          continue;
        }
        if (diverged) {
          // Keep the longest suffix of `buffer` that is still a strict prefix of ANY secret.
          const nextLen = longestSharedPrefixOfSuffix(buffer, secrets);
          const flushLen = buffer.length - nextLen;
          const released = buffer.slice(0, flushLen);
          activeSecretPrefix = nextLen > 0 ? buffer.slice(flushLen) : '';
          activeBestCompleteLen =
            activeSecretPrefix.length > 0 && secretSet.has(activeSecretPrefix)
              ? activeSecretPrefix.length
              : 0;
          emitBoundedText(released, true);
          continue;
        }
        // Consumed all of `pending` while at least one secret remains viable.
        activeSecretPrefix = buffer;
        if (!forceFlush) {
          return;
        }
        const released = activeSecretPrefix;
        activeSecretPrefix = '';
        activeBestCompleteLen = 0;
        emitBoundedText(released, false);
        break;
      }

      if (suppressingTokenTail) {
        const match = TOKEN_BODY_PREFIX_REGEX.exec(pending);
        const bodyLen = match ? match[0].length : 0;
        if (bodyLen === pending.length && !forceFlush) {
          pending = '';
          return;
        }
        pending = pending.slice(bodyLen);
        suppressingTokenTail = false;
        if (pending.length === 0) {
          break;
        }
      }

      const nlIdx = pending.search(/[\r\n]/);
      if (nlIdx !== -1 && Buffer.byteLength(pending.slice(0, nlIdx), 'utf8') <= maxLineBytes) {
        const line = pending.slice(0, nlIdx);
        pending = pending.slice(nlIdx + 1);
        if (line.length > 0) {
          sanitizeAndEmit(line);
        }
        continue;
      }

      if (nlIdx === -1 && !forceFlush && Buffer.byteLength(pending, 'utf8') <= maxLineBytes) {
        break;
      }

      if (nlIdx === -1 && forceFlush) {
        const line = pending;
        pending = '';
        sanitizeAndEmit(line);
        break;
      }

      // 1. Compute UTF-8-safe byte boundary FIRST so carry calculations can never
      //    be pulled backward into a credential by post-hoc multibyte trimming.
      const byteSafeEnd = findUtf8SafeEnd(pending, maxLineBytes);
      const candidate = pending.slice(0, byteSafeEnd);
      const maxLookbehind = Math.min(MAX_CREDENTIAL_LOOKBEHIND, Math.floor(candidate.length / 2));

      // 2. Check arbitrary-length (and overlapping) configured literal secrets spanning the boundary.
      //    If the longest unresolved prefix exceeds `maxLookbehind` or starts at index 0,
      //    transition to multi-pattern `activeSecretPrefix` state so zero chars leak.
      const longestSuffixLen = longestSharedPrefixOfSuffix(candidate, secrets);
      if (longestSuffixLen > 0) {
        const start = candidate.length - longestSuffixLen;
        if (longestSuffixLen > maxLookbehind || start === 0) {
          if (start > 0) {
            let headEnd = start;
            if (headEnd > 1) {
              const prev = candidate.charCodeAt(headEnd - 1);
              if (prev >= 0xd800 && prev <= 0xdbff) {
                headEnd -= 1;
              }
            }
            const head = pending.slice(0, headEnd);
            pending = pending.slice(headEnd);
            sanitizeAndEmit(head, true);
            continue;
          }
          activeSecretPrefix = candidate;
          activeBestCompleteLen = secrets.includes(candidate) ? candidate.length : 0;
          pending = pending.slice(candidate.length);
          continue;
        }
      }

      // 3. Check for an unclosed credential token touching the end of `candidate`.
      const openMatch = TRAILING_OPEN_CREDENTIAL_REGEX.exec(candidate);
      if (openMatch && openMatch.index >= 0) {
        const tokenStart = openMatch.index;
        const tokenSpan = candidate.length - tokenStart;
        if (tokenStart > 0 && tokenSpan <= maxLookbehind) {
          // Keep the entire token intact for the next segment.
          let cut = tokenStart;
          if (cut > 1) {
            const prev = candidate.charCodeAt(cut - 1);
            if (prev >= 0xd800 && prev <= 0xdbff) {
              cut -= 1;
            }
          }
          const chunk = pending.slice(0, cut);
          pending = pending.slice(cut);
          sanitizeAndEmit(chunk, true);
          continue;
        }

        // Token exceeds the lookbehind window (or fills the slice): emit redacted
        // placeholder and stay in `suppressingTokenTail` mode across subsequent segments.
        const prefixHeader = openMatch[1] ?? '';
        const replacement = /^bearer\s+/i.test(prefixHeader) ? 'Bearer [REDACTED]' : '[REDACTED]';
        const redactedHead = `${candidate.slice(0, tokenStart)}${replacement}`;
        pending = pending.slice(candidate.length);
        suppressingTokenTail = true;
        sanitizeAndEmit(redactedHead, true);
        continue;
      }

      // 4. Preserve short partial credential header prefixes and literal secrets across the cut.
      const partialPrefixCarry = findPartialPrefixCarry(candidate, CREDENTIAL_PREFIXES);
      let partialSecretCarry = 0;
      for (const secret of secrets) {
        if (secret.length <= 1) {
          continue;
        }
        const len = longestSecretPrefixOfSuffix(candidate, secret);
        if (len > partialSecretCarry && len <= maxLookbehind) {
          partialSecretCarry = len;
        }
      }
      const keepTail = Math.min(
        Math.max(partialPrefixCarry, partialSecretCarry),
        maxLookbehind,
      );
      let cut = Math.max(1, candidate.length - keepTail);

      // Avoid splitting a literal secret that straddles `cut`.
      for (const secret of secrets) {
        if (!secret) {
          continue;
        }
        let idx = candidate.indexOf(secret);
        while (idx !== -1) {
          if (idx < cut && idx + secret.length > cut) {
            if (idx > 0) {
              cut = idx;
            } else {
              // Single secret spans from start past `cut`: redact the whole slice.
              cut = candidate.length;
              break;
            }
          }
          idx = candidate.indexOf(secret, idx + 1);
        }
      }

      // Never split a UTF-16 surrogate pair. Moving backward preserves <= maxLineBytes.
      if (cut < candidate.length && cut > 1) {
        const code = candidate.charCodeAt(cut - 1);
        if (code >= 0xd800 && code <= 0xdbff) {
          cut -= 1;
        }
      }

      const chunk = pending.slice(0, cut);
      pending = pending.slice(cut);
      sanitizeAndEmit(chunk, true);
    }
  };

  return {
    write(chunk) {
      pending += typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk));
      drain(false);
    },
    flush() {
      pending += decoder.end();
      drain(true);
    },
  };
}

export const RESERVED_LOG_KEYS: ReadonlySet<string> = new Set([
  'id',
  'logId',
  'time',
  'timestamp',
  'level',
  'msg',
  'message',
  'source',
  'logKind',
  'logOrigin',
  'eventCode',
  'redactedByRbac',
  '_commitSeq',
  'dedupKey',
  'payloadFingerprint',
  'applicationId',
  'serviceId',
  'instanceId',
  'layer',
  'tenantId',
  'projectId',
  'nodeId',
  'pluginId',
  'component',
  'operation',
  'correlationId',
  'requestId',
  'traceId',
  'runId',
  'executionId',
  'leaseId',
  'leaseEpoch',
  'dispatchAttemptId',
]);

export interface SanitizeUntrustedLogMetaOptions {
  secrets?: readonly string[];
  maxDepth?: number;
  maxKeys?: number;
  maxSerializedBytes?: number;
}

/**
 * Sanitize untrusted plugin/container metadata into a bounded plain object safe for `pluginMeta`.
 * Strips reserved identity/correlation keys, redacts secrets, cleans control chars, and enforces
 * depth, key-count, and serialized byte limits.
 */
export function sanitizeUntrustedLogMeta(
  rawMeta: unknown,
  options: SanitizeUntrustedLogMetaOptions = {},
): Record<string, unknown> | undefined {
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) {
    return undefined;
  }
  const maxDepth = options.maxDepth ?? 3;
  const maxKeys = options.maxKeys ?? 32;
  const maxSerializedBytes = options.maxSerializedBytes ?? 8_192;
  const secrets = (options.secrets ?? []).filter(Boolean);
  let remainingKeys = maxKeys;
  const seen = new WeakSet<object>();

  const sanitizeValue = (value: unknown, depth: number): unknown => {
    if (value === null || value === undefined) {
      return value;
    }
    if (typeof value === 'boolean' || typeof value === 'number') {
      return Number.isFinite(value) || typeof value === 'boolean' ? value : String(value);
    }
    if (typeof value === 'string') {
      const cleaned = stripUnsafeControlChars(redactLogText(value, secrets));
      return cleaned.length > 1024 ? `${cleaned.slice(0, 1024)}…` : cleaned;
    }
    if (typeof value !== 'object') {
      return stripUnsafeControlChars(redactLogText(String(value), secrets));
    }
    if (seen.has(value)) {
      return '[Circular]';
    }
    if (depth >= maxDepth) {
      return '[TruncatedDepth]';
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.slice(0, 16).map((item) => sanitizeValue(item, depth + 1));
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (remainingKeys <= 0) {
          out._truncated = true;
          break;
        }
        if (depth === 0 && RESERVED_LOG_KEYS.has(k)) {
          continue;
        }
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
          continue;
        }
        remainingKeys -= 1;
        out[stripUnsafeControlChars(k).slice(0, 64)] = sanitizeValue(v, depth + 1);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  };

  const result = sanitizeValue(rawMeta, 0);
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return undefined;
  }
  const obj = result as Record<string, unknown>;
  if (Object.keys(obj).length === 0) {
    return undefined;
  }
  try {
    if (Buffer.byteLength(JSON.stringify(obj), 'utf8') > maxSerializedBytes) {
      return { _truncated: true, reason: 'max_bytes_exceeded' };
    }
  } catch {
    return { _truncated: true, reason: 'unserializable' };
  }
  return obj;
}
