import { describe, expect, it } from 'vitest';
import { isReservedRcCandidateId, verifyCandidateIdentity } from '../../src/core/candidate-identity';

const candidate = {
  candidateId: 'platform-1.2.3-rc.1',
  commit: 'a'.repeat(40),
  runId: '123',
  gateRunId: '456',
  bundleDigest: 'b'.repeat(64),
};

describe('stable promotion candidate identity', () => {
  // case: S-377.3
  it('rejects malformed recorded evidence even when requested unchanged', () => {
    for (const invalid of [
      { ...candidate, candidateId: '' },
      { ...candidate, commit: 'master' },
      { ...candidate, runId: '' },
      { ...candidate, gateRunId: 'latest' },
      { ...candidate, bundleDigest: 'abc' },
    ]) {
      expect(verifyCandidateIdentity(invalid, invalid)).toBe(false);
    }
  });

  // case: S-377.3
  it('accepts only the exact sealed candidate', () => {
    expect(verifyCandidateIdentity(candidate, { ...candidate })).toBe(true);
    for (const changed of [
      { ...candidate, candidateId: 'platform-1.2.3-rc.2' },
      { ...candidate, runId: '124' },
      { ...candidate, gateRunId: '457' },
      { ...candidate, commit: 'c'.repeat(40) },
      { ...candidate, bundleDigest: 'c'.repeat(64) },
      { ...candidate, bundleDigest: '' },
    ]) {
      expect(verifyCandidateIdentity(candidate, changed)).toBe(false);
    }
  });
});

it('S-377.3 reserves RC IDs for the separate promotion path', () => {
  expect(isReservedRcCandidateId('platform-1.2.3-rc.1')).toBe(true);
  expect(isReservedRcCandidateId('platform-1.2.3-stable-abc')).toBe(false);
});
