import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  computeOutcomeId,
  shouldApplyOutcome,
  type CompletedTurnEvidence,
} from '../../src/studio/outcome-evidence.js';

function nodeOutcomeId(parts: Parameters<typeof computeOutcomeId>[0]): string {
  const canonical = [
    parts.projectId,
    parts.sessionId,
    parts.turnId,
    parts.evaluatorId,
    parts.artifactPath,
    parts.artifactDigest,
  ].join('\0');
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 32);
}

function makeEvidence(overrides: Partial<CompletedTurnEvidence> = {}): CompletedTurnEvidence {
  return {
    outcomeId: '0123456789abcdef0123456789abcdef',
    projectId: 'proj-1',
    sessionId: 'sess-1',
    runId: 'run-1',
    turnId: 'turn-1',
    turnSequence: 1,
    evaluatorId: 'local-plugin',
    artifactPath: '.kb/plugins/demo',
    artifactDigest: 'sha256:abc',
    workspaceMode: 'local',
    completedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('computeOutcomeId', () => {
  it('matches node:crypto SHA-256 digest bit-for-bit across boundary lengths and UTF-8 inputs', () => {
    const cases: Array<Parameters<typeof computeOutcomeId>[0]> = [
      {
        projectId: '',
        sessionId: '',
        turnId: '',
        evaluatorId: '',
        artifactPath: '',
        artifactDigest: '',
      },
      {
        projectId: 'proj-1',
        sessionId: 'sess-1',
        turnId: 'turn-1',
        evaluatorId: 'eval',
        artifactPath: '.kb/plugins/demo',
        artifactDigest: 'deadbeef',
      },
      {
        // Multi-byte UTF-8, Cyrillic, CJK, and emoji
        projectId: 'проект-α',
        sessionId: 'セッション-1',
        turnId: 'turn-🚀',
        evaluatorId: 'eval-✓',
        artifactPath: 'plugins/тест/index.ts',
        artifactDigest: 'café',
      },
    ];

    // Exercise SHA-256 64-byte padding boundaries (55, 56, 63, 64, 65, 119, 120, 128 bytes total).
    // Five '\0' separators take 5 bytes, so payload lengths subtract 5.
    for (const totalBytes of [55, 56, 63, 64, 65, 119, 120, 128, 257]) {
      cases.push({
        projectId: 'a'.repeat(totalBytes - 5),
        sessionId: '',
        turnId: '',
        evaluatorId: '',
        artifactPath: '',
        artifactDigest: '',
      });
    }

    for (const input of cases) {
      const actual = computeOutcomeId(input);
      const expected = nodeOutcomeId(input);
      expect(actual).toBe(expected);
      expect(actual).toMatch(/^[0-9a-f]{32}$/);
    }
  });

  it('uses NUL separation so adjacent field boundaries cannot collide', () => {
    const first = computeOutcomeId({
      projectId: 'ab',
      sessionId: 'c',
      turnId: 't',
      evaluatorId: 'e',
      artifactPath: 'p',
      artifactDigest: 'd',
    });
    const second = computeOutcomeId({
      projectId: 'a',
      sessionId: 'bc',
      turnId: 't',
      evaluatorId: 'e',
      artifactPath: 'p',
      artifactDigest: 'd',
    });

    expect(first).not.toBe(second);
    expect(first).toBe(nodeOutcomeId({
      projectId: 'ab',
      sessionId: 'c',
      turnId: 't',
      evaluatorId: 'e',
      artifactPath: 'p',
      artifactDigest: 'd',
    }));
  });
});

describe('shouldApplyOutcome', () => {
  it('enforces same-session monotonic turnSequence and completedAt tie-breaking', () => {
    const current = makeEvidence({ turnSequence: 3, completedAt: '2026-01-01T10:00:00.000Z' });

    expect(shouldApplyOutcome(undefined, current)).toBe(true);
    expect(shouldApplyOutcome(current, makeEvidence({ sessionId: 'other', turnSequence: 99 }))).toBe(false);
    expect(shouldApplyOutcome(current, makeEvidence({ turnSequence: 4, completedAt: '2026-01-01T09:00:00.000Z' }))).toBe(true);
    expect(shouldApplyOutcome(current, makeEvidence({ turnSequence: 2, completedAt: '2026-01-01T12:00:00.000Z' }))).toBe(false);
    expect(shouldApplyOutcome(current, makeEvidence({ turnSequence: 3, completedAt: '2026-01-01T10:00:00.000Z' }))).toBe(true);
    expect(shouldApplyOutcome(current, makeEvidence({ turnSequence: 3, completedAt: '2026-01-01T10:00:01.000Z' }))).toBe(true);
    expect(shouldApplyOutcome(current, makeEvidence({ turnSequence: 3, completedAt: '2026-01-01T09:59:59.000Z' }))).toBe(false);
  });
});
