import assert from 'node:assert/strict';
import test from 'node:test';
import { packedConsumerManifest } from './packed-consumer-manifest.mjs';

// case: S-284.23
test('the isolated consumer uses the exact packed SDK version', () => {
  const fixture = { dependencies: { '@kb-labs/sdk': 'workspace:*' }, private: true };
  for (const version of ['2.121.0', '2.122.0-rc.1']) {
    const manifest = packedConsumerManifest(fixture, version);
    assert.equal(manifest.dependencies['@kb-labs/sdk'], version);
    assert.equal(fixture.dependencies['@kb-labs/sdk'], 'workspace:*');
  }
  assert.throws(() => packedConsumerManifest({ dependencies: { '@kb-labs/sdk': '2.120.1' } }, '2.121.0'));
});
