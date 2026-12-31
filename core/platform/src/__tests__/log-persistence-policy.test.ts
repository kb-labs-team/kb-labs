import { describe, expect, it } from 'vitest';
import {
  buildDefaultLogRetentionRules,
  matchesLogRetentionRule,
  resolveLogRetention,
} from '../adapters/log-persistence.js';

describe('Log persistence policy for request kinds (S-480.1)', () => {
  // case: S-480.1
  it('matches requestKind rule filter against fields["http.request_kind"]', () => {
    const rule = {
      match: { level: ['debug' as const, 'trace' as const], requestKind: ['probe' as const, 'polling' as const] },
      maxAgeMs: 0,
    };
    expect(matchesLogRetentionRule({ level: 'debug', source: 'state-daemon', fields: { 'http.request_kind': 'polling' } }, rule)).toBe(true);
    expect(matchesLogRetentionRule({ level: 'debug', source: 'state-daemon', fields: { 'http.request_kind': 'probe' } }, rule)).toBe(true);
    expect(matchesLogRetentionRule({ level: 'debug', source: 'state-daemon', fields: { 'http.request_kind': 'business' } }, rule)).toBe(false);
    expect(matchesLogRetentionRule({ level: 'debug', source: 'state-daemon', fields: {} }, rule)).toBe(false);
    expect(matchesLogRetentionRule({ level: 'info', source: 'state-daemon', fields: { 'http.request_kind': 'polling' } }, rule)).toBe(false);
  });

  // case: S-480.1
  it('drops routine probe/polling debug logs in default rules while keeping escalated info/warn, business debug, and audit events', () => {
    const rules = buildDefaultLogRetentionRules({ maxAgeDebug: 30 * 60_000 });
    expect(rules.length).toBeGreaterThan(0);

    expect(
      resolveLogRetention({ level: 'debug', source: 'state-daemon', fields: { 'http.request_kind': 'polling' } }).maxAgeMs,
    ).toBe(0);
    expect(
      resolveLogRetention({ level: 'debug', source: 'kb-host', fields: { 'http.request_kind': 'probe' } }).maxAgeMs,
    ).toBe(0);
    expect(
      resolveLogRetention({ level: 'trace', source: 'kb-host', fields: { 'http.request_kind': 'probe' } }).maxAgeMs,
    ).toBe(0);

    expect(
      resolveLogRetention({ level: 'info', source: 'state-daemon', fields: { 'http.request_kind': 'polling' } }).maxAgeMs,
    ).toBeGreaterThan(0);
    expect(
      resolveLogRetention({ level: 'warn', source: 'kb-host', fields: { 'http.request_kind': 'probe' } }).maxAgeMs,
    ).toBeGreaterThan(0);
    expect(
      resolveLogRetention({ level: 'debug', source: 'kb-host', fields: { 'http.request_kind': 'business' } }).maxAgeMs,
    ).toBe(30 * 60_000);
    expect(
      resolveLogRetention({ level: 'debug', source: 'kb-host', fields: {} }).maxAgeMs,
    ).toBe(30 * 60_000);
    expect(
      resolveLogRetention({
        level: 'debug',
        source: 'gateway',
        fields: { 'http.request_kind': 'probe', event: 'auth.login' },
      }).maxAgeMs,
    ).toBeGreaterThan(0);
  });

  // case: S-480.1
  it('honors explicit user retention.rules first-match-wins without overriding them', () => {
    const resolved = resolveLogRetention(
      { level: 'debug', source: 'state-daemon', fields: { 'http.request_kind': 'polling' } },
      {
        rules: [
          { match: { level: ['debug'], requestKind: ['polling'] }, maxAgeMs: 60_000 },
        ],
      },
    );
    expect(resolved.maxAgeMs).toBe(60_000);
  });
});
