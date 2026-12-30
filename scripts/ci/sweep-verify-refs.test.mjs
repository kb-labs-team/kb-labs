import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVerifyRefTimestampMs, selectExpiredVerifyRefs } from './sweep-verify-refs.mjs';

test('parseVerifyRefTimestampMs parses compact UTC stamp without GNU date', () => {
  assert.equal(
    parseVerifyRefTimestampMs('refs/heads/verify/stream/20261215T212000Z-abcdef1234'),
    Date.UTC(2026, 11, 15, 21, 20, 0),
  );
  assert.equal(parseVerifyRefTimestampMs('refs/heads/verify/rolling/branches/master'), null);
  assert.equal(parseVerifyRefTimestampMs('refs/heads/verify/stream/20261345T000000Z-abc'), null);
});

test('selectExpiredVerifyRefs selects only verify refs strictly older than cutoff', () => {
  const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);
  const refs = [
    'refs/heads/verify/stream/20261215T212000Z-old1',
    'refs/heads/verify/stream/20261227T115959Z-old2',
    'refs/heads/verify/stream/20261227T120000Z-exact',
    'refs/heads/verify/stream/20261229T000000Z-fresh',
    'refs/heads/verify/rolling/branches/main',
    'refs/heads/kb/20260101T000000Z-not-verify',
  ];
  assert.deepEqual(selectExpiredVerifyRefs(refs, { nowMs, maxAgeDays: 3 }), [
    'verify/stream/20261215T212000Z-old1',
    'verify/stream/20261227T115959Z-old2',
  ]);
});
