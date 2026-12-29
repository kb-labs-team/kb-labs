import { describe, expect, it } from 'vitest';
import { redactToolSecrets } from '../contracts/tool-secrets.js';
import { SecretRedactionGuard } from '../core/guards/secret-redaction-guard.js';
import { makeRunCtx } from '../sdk/testing.js';
import type { ToolExecCtx } from '../sdk/index.js';

const KBL_PAT = 'kbl_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234';
const KBL_APP = 'kbl_app_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234';
const KBL_HOST = 'kbl_host_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234';
const KBL_ENROLL = 'kbl_enroll_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234';
const KBRT = 'kbrt_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234';
const JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
const BEARER = 'Bearer 0123456789abcdef_GHIJKL';
const PEM = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7M',
  '-----END RSA PRIVATE KEY-----',
].join('\n');

function createDummyCtx(): ToolExecCtx {
  return {
    toolCallId: 'call-1',
    toolName: 'fs_read',
    input: {},
    iteration: 1,
    abortSignal: new AbortController().signal,
    requestId: 'req-1',
    run: makeRunCtx({
      requestId: 'req-1',
    }),
  };
}

describe('S-384.4 agent tool secret redaction', () => {
  // case: S-384.4
  it('redacts kbl_*, kbrt_*, JWT, Bearer, and PEM private keys', () => {
    const sample = [
      `pat=${KBL_PAT}`,
      `app=${KBL_APP}`,
      `host=${KBL_HOST}`,
      `enroll=${KBL_ENROLL}`,
      `rt=${KBRT}`,
      `jwt=${JWT}`,
      `auth=${BEARER}`,
      PEM,
    ].join('\n');

    const redacted = redactToolSecrets(sample);

    expect(redacted).not.toContain(KBL_PAT);
    expect(redacted).not.toContain(KBL_APP);
    expect(redacted).not.toContain(KBL_HOST);
    expect(redacted).not.toContain(KBL_ENROLL);
    expect(redacted).not.toContain(KBRT);
    expect(redacted).not.toContain(JWT);
    expect(redacted).not.toContain('0123456789abcdef_GHIJKL');
    expect(redacted).not.toContain('MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7M');
    expect(redacted).toContain('[REDACTED:kbl-token]');
    expect(redacted).toContain('[REDACTED:kbrt-token]');
    expect(redacted).toContain('[REDACTED:jwt]');
    expect(redacted).toContain('Bearer [REDACTED]');
    expect(redacted).toContain('[REDACTED:private-key]');
  });

  // case: S-384.4
  it('sanitizes tool output through SecretRedactionGuard', () => {
    const guard = new SecretRedactionGuard();
    const res = guard.validateOutput('shell', `token: ${KBL_PAT}`, createDummyCtx());

    expect(res.ok).toBe(false);
    if (!res.ok) {
      if (res.action !== 'sanitize') { throw new Error('Expected sanitized output'); }
      expect(res.sanitized).not.toContain(KBL_PAT);
      expect(res.sanitized).toContain('[REDACTED:kbl-token]');
    }

    const clean = guard.validateOutput('shell', 'hello world', createDummyCtx());
    expect(clean.ok).toBe(true);
  });

  // case: S-384.4
  it('completes 1 MB unmatched PEM redaction in under 25 ms (ReDoS guard)', () => {
    const payload = '-----BEGIN RSA PRIVATE KEY-----\n' + 'A'.repeat(1_000_000);
    const start = performance.now();
    const out = redactToolSecrets(payload);
    const elapsedMs = performance.now() - start;
    expect(out).toBe(payload);
    expect(elapsedMs).toBeLessThan(25);
  });
});
