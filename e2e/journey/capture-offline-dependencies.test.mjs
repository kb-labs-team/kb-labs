import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { captureOfflineDependencies, lockedExternalPackages } from './capture-offline-dependencies.mjs';

test('S-377.2 capture verifies registry bytes against the lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-capture-'));
  try {
    const bytes = Buffer.from('archive');
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    const lock = join(dir, 'lock.yaml');
    await writeFile(lock, JSON.stringify({lockfileVersion:'9.0',packages:{'example@1.0.0':{resolution:{integrity}}}}));
    const response = value => ({ok:true, body: Readable.from([Buffer.from(value)])});
    const fetcher = async url => String(url).endsWith('.tgz')
      ? response(bytes)
      : response(JSON.stringify({time:{'1.0.0':'2026-01-01T00:00:00Z'},versions:{'1.0.0':{name:'example',version:'1.0.0',dist:{integrity,tarball:'https://registry.npmjs.org/example/-/example.tgz'}}}}));
    const result = await captureOfflineDependencies(lock, join(dir, 'out'), fetcher, {reserveBytes:0,maxTotalBytes:1024*1024});
    assert.equal(result.packages, 1);
    const manifest = JSON.parse(await readFile(join(dir, 'out/manifest.json')));
    assert.equal(manifest.packages[0].integrity, integrity);
    await assert.rejects(captureOfflineDependencies(lock, join(dir, 'bad'), async url =>
      String(url).endsWith('.tgz') ? response('bad') : fetcher(url), {reserveBytes:0,maxTotalBytes:1024*1024}), /integrity mismatch/);
    assert.throws(()=>lockedExternalPackages({lockfileVersion:'9.0',packages:{'bad@1.0.0':{}}}));
  } finally { await rm(dir, {recursive:true,force:true}); }
});

test('capture rejects oversized streams and invalid concurrency', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-capture-quota-'));
  try {
    const lock = join(dir, 'lock.json');
    await writeFile(lock, JSON.stringify({lockfileVersion:'9.0',packages:{'example@1.0.0':{resolution:{integrity:'sha512-YQ=='}}}}));
    const fetcher = async () => ({ok:true, body:Readable.from([Buffer.alloc(20)])});
    await assert.rejects(captureOfflineDependencies(lock, join(dir,'large'), fetcher,
      {reserveBytes:0,maxTotalBytes:1024,maxMetadataBytes:10}), /quota/);
    await assert.rejects(captureOfflineDependencies(lock, join(dir,'invalid'), fetcher,
      {concurrency:0}), /concurrency/);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
