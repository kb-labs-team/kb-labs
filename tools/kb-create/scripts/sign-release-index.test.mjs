import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const signer = new URL('./sign-release-index.mjs', import.meta.url);

test('signs the exact release-index bytes and emits the pinned raw public key', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-create-sign-index-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const indexPath = join(dir, 'release-index.json');
  const indexBytes = Buffer.from('{"schema":"test"}\n');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const encodedPrivateKey = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  writeFileSync(indexPath, indexBytes);

  const signaturePath = join(dir, 'staged.sig');
  const result = spawnSync(process.execPath, [signer.pathname, indexPath, signaturePath], {
    encoding: 'utf8',
    env: { ...process.env, RELEASE_INDEX_SIGNING_KEY: encodedPrivateKey },
  });
  assert.equal(result.status, 0, result.stderr);
  const rawPublicKey = Buffer.from(result.stdout.trim(), 'base64');
  assert.equal(rawPublicKey.length, 32);
  assert.equal(rawPublicKey.toString('base64url'), publicKey.export({ format: 'jwk' }).x);
  const signature = Buffer.from(readFileSync(signaturePath, 'utf8').trim(), 'base64');
  assert.equal(signature.length, 64);
  assert.equal(verify(null, indexBytes, publicKey, signature), true);
  assert.equal(verify(null, Buffer.concat([indexBytes, Buffer.from('tampered')]), publicKey, signature), false);
});

test('rejects a missing signing key clearly', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-create-sign-index-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [signer.pathname, join(dir, 'release-index.json')], {
    encoding: 'utf8',
    env: { ...process.env, RELEASE_INDEX_SIGNING_KEY: '' },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /RELEASE_INDEX_SIGNING_KEY/);
});
