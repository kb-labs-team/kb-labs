import { describe, expect, it, vi } from 'vitest';
import { createBoundedRedactingLineCapture, sanitizeUntrustedLogMeta } from '@kb-labs/core-platform';
import { createAttemptScopedLogger, HostLogShipper } from '../log-shipper.js';

describe('HostLogShipper & streaming redaction', () => {
  // case: S-425.1
  it('blocks local-only and expired-permit execution logs before network egress', async () => {
    let nowMs = 10_000;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ accepted: 1, duplicates: 0, conflicts: [], rejected: [], durable: true }), { status: 200 }));
    const shipper = new HostLogShipper({
      gatewayUrl: 'https://cloud.example.com',
      hostId: 'host_1',
      getMachineToken: () => 'kbl_host_secret123456',
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
      flushIntervalMs: 60_000,
    });

    const localOnlyAttempt = { mode: 'lease' as const, executionId: 'e1', leaseId: 'l1', epoch: 1 };
    shipper.setExecutionPermit(localOnlyAttempt, { policy: 'local-only', permitUntil: nowMs + 60_000 });
    expect(
      shipper.enqueueExecution({ attempt: localOnlyAttempt, level: 'info', message: 'secret nda log' }),
    ).toBe(false);

    const expiringAttempt = { mode: 'lease' as const, executionId: 'e2', leaseId: 'l2', epoch: 1 };
    shipper.setExecutionPermit(expiringAttempt, { policy: 'remote-allowed', permitUntil: nowMs + 5_000 });
    expect(
      shipper.enqueueExecution({ attempt: expiringAttempt, level: 'info', message: 'queued before expiry' }),
    ).toBe(true);

    // Advance past permit expiry before network flush: must NOT egress.
    nowMs += 10_000;
    await shipper.flushOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(shipper.dropped.residencyDenied).toBe(1);
    expect(shipper.dropped.permitExpired).toBe(1);
    await shipper.shutdown(50);
  });

  // case: S-384.4
  it('redacts secrets split across chunks, bounds unterminated lines, and isolates pluginMeta', () => {
    const secret = 'kbl_host_supersecret987654321';
    const lines: string[] = [];
    const capture = createBoundedRedactingLineCapture((line) => lines.push(line), {
      getSecrets: () => [secret],
      maxLineBytes: 512,
    });
    capture.write(`prefix ${secret.slice(0, 12)}`);
    capture.write(`${secret.slice(12)} suffix\n`);
    capture.write('a'.repeat(1200));
    capture.flush();

    expect(lines.join('\n')).not.toContain(secret);
    expect(lines.some((line) => line.includes('[truncated-line]'))).toBe(true);

    const meta = sanitizeUntrustedLogMeta(
      { id: 'spoof', msg: 'spoof', nodeId: 'host_evil', okKey: 'hello', nestedToken: secret },
      { secrets: [secret] },
    );
    expect(meta).toEqual({ okKey: 'hello', nestedToken: '[REDACTED]' });
  });

  // case: S-421.8
  it('purges rejected 409 attempt entries without dropping lifecycle events', async () => {
    const bodies: Array<{ entries: Array<{ kind: string }> }> = [];
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as { entries: Array<{ kind: string }> });
        return new Response('conflict', { status: 409 });
      })
      .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as { entries: Array<{ kind: string }> });
        return new Response(JSON.stringify({ accepted: 1, duplicates: 0, conflicts: [], rejected: [], durable: true }), { status: 200 });
      });

    const shipper = new HostLogShipper({
      gatewayUrl: 'http://127.0.0.1:4000',
      hostId: 'host_1',
      getMachineToken: () => 'kbl_host_token123456',
      fetchImpl: fetchMock as unknown as typeof fetch,
      flushIntervalMs: 60_000,
    });
    const attempt = { mode: 'ws-dispatch' as const, executionId: 'exec_1', dispatchAttemptId: 'disp_1' };
    shipper.setExecutionPermit(attempt, { policy: 'remote-allowed', permitUntil: Date.now() + 60_000 });
    shipper.enqueueLifecycle('info', 'host-agent.connected', { connected: true });
    const logger = createAttemptScopedLogger({ shipper, attempt });
    logger.info('Execution step started');
    await shipper.flushOnce();
    await shipper.flushOnce();

    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.entries.map((e) => e.kind)).toEqual(['lifecycle', 'execution']);
    expect(bodies[1]!.entries.map((e) => e.kind)).toEqual(['lifecycle']);
    await shipper.shutdown(50);
  });

  // case: S-421.8
  it('requeues unconfirmed entries when ACK reports durable:false and redacts UTF-8/oversized tokens', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      calls += 1;
      const body = JSON.parse(String(init?.body)) as { entries: Array<{ clientEventId: string }> };
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            accepted: body.entries.length,
            duplicates: 0,
            conflicts: [],
            rejected: [],
            durable: false,
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          accepted: body.entries.length,
          duplicates: 0,
          conflicts: [],
          rejected: [],
          durable: true,
        }),
        { status: 200 },
      );
    });

    let nowMs = 50_000;
    const shipper = new HostLogShipper({
      gatewayUrl: 'http://127.0.0.1:4000',
      hostId: 'host_1',
      getMachineToken: () => 'kbl_host_token123456',
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
      minBackoffMs: 100,
      flushIntervalMs: 60_000,
    });
    shipper.enqueueLifecycle('info', 'host-agent.connected', { connected: true });
    await shipper.flushOnce();
    expect(shipper.getQueueStats().queueSize).toBe(1);
    nowMs += 500;
    await shipper.flushOnce();
    expect(calls).toBe(2);
    expect(shipper.getQueueStats().queueSize).toBe(0);
    await shipper.shutdown(50);

    // Multi-byte UTF-8 padding + split codepoint + oversized Bearer token (> 512 chars)
    const secret = 'kbl_host_multibyte_edge_secret_98765';
    const oversizedToken = `Bearer ${'Z'.repeat(5_000)}`;
    const lines: string[] = [];
    const capture = createBoundedRedactingLineCapture((line) => lines.push(line), {
      maxLineBytes: 512,
    });
    const rawBuf = Buffer.from(`${'Ж'.repeat(245)} ${secret} end\n${oversizedToken} done\n`, 'utf8');
    // Split mid-codepoint every 7 bytes to exercise StringDecoder.
    for (let i = 0; i < rawBuf.length; i += 7) {
      capture.write(rawBuf.subarray(i, i + 7));
    }
    capture.flush();
    const joined = lines.join('\n');
    expect(joined).not.toContain('multibyte_edge_secret');
    expect(joined).not.toContain('kbl_host_');
    expect(joined).not.toContain('ZZZZZZZZZZ');
    expect(joined).toContain('Bearer [REDACTED]');
  });

  // case: S-421.8
  // case: S-384.4
  it('requeues incomplete ACK {"durable":true} and redacts arbitrary-length configured literal secrets', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      calls += 1;
      const body = JSON.parse(String(init?.body)) as { entries: Array<{ clientEventId: string }> };
      if (calls === 1) {
        return new Response(JSON.stringify({ durable: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          accepted: body.entries.length,
          duplicates: 0,
          conflicts: [],
          rejected: [],
          durable: true,
        }),
        { status: 200 },
      );
    });

    let nowMs = 80_000;
    const shipper = new HostLogShipper({
      gatewayUrl: 'http://127.0.0.1:4000',
      hostId: 'host_1',
      getMachineToken: () => 'kbl_host_token123456',
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
      minBackoffMs: 100,
      flushIntervalMs: 60_000,
    });
    shipper.enqueueLifecycle('info', 'host-agent.connected', { connected: true });
    await shipper.flushOnce();
    expect(shipper.getQueueStats().queueSize).toBe(1);
    nowMs += 500;
    await shipper.flushOnce();
    expect(calls).toBe(2);
    expect(shipper.getQueueStats().queueSize).toBe(0);
    await shipper.shutdown(50);

    // 700-char configured literal secret with 600 chars before maxLineBytes (650).
    const longSecret = `customsec_${'Q'.repeat(690)}`;
    const lines: string[] = [];
    const capture = createBoundedRedactingLineCapture((line) => lines.push(line), {
      getSecrets: () => [longSecret],
      maxLineBytes: 650,
    });
    capture.write(`prefix ${longSecret.slice(0, 600)}`);
    capture.write(`${longSecret.slice(600)} tail\n`);
    capture.flush();
    const joined = lines.join('\n');
    expect(joined).not.toContain('customsec_');
    expect(joined).not.toContain('QQQQQQQQQQ');
    expect(joined).toContain('[REDACTED]');

    // Overlapping configured literal secrets sharing a 600-char prefix across maxLineBytes (550).
    const sharedPrefix = `ovl_${'M'.repeat(596)}`;
    const secretA = `${sharedPrefix}_ALPHA_END`;
    const secretB = `${sharedPrefix}_BETA_END`;
    const ovlLines: string[] = [];
    const ovlCapture = createBoundedRedactingLineCapture((line) => ovlLines.push(line), {
      getSecrets: () => [secretA, secretB],
      maxLineBytes: 550,
    });
    ovlCapture.write(`start ${secretB}\n`);
    ovlCapture.flush();
    const ovlJoined = ovlLines.join('\n');
    expect(ovlJoined).not.toContain('ovl_MMMM');
    expect(ovlJoined).not.toContain('BETA_END');
    expect(ovlJoined).toContain('[REDACTED]');

    // Strict-prefix secrets [A, A + "XYZ"] where A (600 chars) > maxLineBytes (550),
    // including splits across multiple write() calls.
    const prefixSecret = `pfx_${'K'.repeat(596)}`;
    const chunkCases = [
      [prefixSecret],
      [`${prefixSecret}X!`],
      [`${prefixSecret}XYZ`],
      [`${prefixSecret}X`],
      [`${prefixSecret}X`, '!'],
      [`${prefixSecret}XY`, '!'],
      [`${prefixSecret}X`, 'YZ'],
    ];
    for (const chunks of chunkCases) {
      const pfxLines: string[] = [];
      const pfxCap = createBoundedRedactingLineCapture((line) => pfxLines.push(line), {
        getSecrets: () => [prefixSecret, `${prefixSecret}XYZ`],
        maxLineBytes: 550,
      });
      for (const chunk of chunks) {
        pfxCap.write(chunk);
      }
      pfxCap.flush();
      const out = pfxLines.join('\n');
      expect(out, `chunks=${chunks.map((c) => c.length).join(',')}`).not.toContain('KKKK');
      expect(out, `chunks=${chunks.map((c) => c.length).join(',')}`).toContain('[REDACTED]');
    }
  });
});
