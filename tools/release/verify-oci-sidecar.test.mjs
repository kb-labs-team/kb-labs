import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImageManifest, IMAGE_NAMES } from './create-image-manifest.mjs';
import { verifyOciSidecar } from './verify-oci-sidecar.mjs';

const sha = (data) => createHash('sha256').update(data).digest('hex');

// case: S-377.8
test('verifies every OCI archive against independent evidence and rejects tampering', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oci-sidecar-test-'));
  try {
    const fixture = JSON.parse(execFileSync('python3', ['-c', `
import hashlib, io, json, pathlib, sys, tarfile
root = pathlib.Path(sys.argv[1])
digest = lambda data: 'sha256:' + hashlib.sha256(data).hexdigest()
config = b'{}'
manifest = json.dumps({'config': {'digest': digest(config)}, 'layers': []}).encode()
with tarfile.open(root / 'fixture.tar', 'w') as tar:
    for name, data in {'index.json': json.dumps({'manifests': [{'digest': digest(manifest)}]}).encode(),
                       'blobs/sha256/' + digest(config)[7:]: config,
                       'blobs/sha256/' + digest(manifest)[7:]: manifest}.items():
        info = tarfile.TarInfo(name)
        info.size = len(data)
        tar.addfile(info, io.BytesIO(data))
print(json.dumps({'digest': digest(manifest)}))
`, dir], { encoding: 'utf8' }));
    const trusted = { repository: 'kb-labs-team/kb-labs', commit: 'a'.repeat(40), candidateId: 'rc-1',
      version: '1.2.3', candidateRunId: '123', bundleDigest: 'b'.repeat(64), runAttempt: '1' };
    const manifest = createImageManifest(trusted, IMAGE_NAMES.map(image => ({ image, digest: fixture.digest })));
    manifest.runAttempt = '1';
    manifest.archives = {};
    const bytes = readFileSync(join(dir, 'fixture.tar'));
    for (const image of IMAGE_NAMES) {
      const file = `${image}.oci.tar`;
      writeFileSync(join(dir, file), bytes);
      manifest.archives[image] = { file, sha256: sha(bytes) };
    }
    const sidecar = JSON.stringify({ ...manifest, approved: true, ready: true });
    writeFileSync(join(dir, 'oci-sidecar.json'), sidecar);
    trusted.sidecarSha256 = sha(sidecar);
    verifyOciSidecar(dir, trusted);
    const zipPath = join(dir, 'artifact.zip');
    const zipProgram = `
import pathlib, sys, zipfile
root = pathlib.Path(sys.argv[1])
with zipfile.ZipFile(root / 'artifact.zip', 'w') as z:
    for p in root.iterdir():
        if p.name.endswith('.oci.tar') or p.name == 'oci-sidecar.json':
            z.write(p, p.name)
    for p in root.glob('*.oci.tar'):
        z.writestr(p.name.replace('.oci.tar', '.metadata.json'), '{}')
`;
    execFileSync('python3', ['-c', zipProgram, dir]);
    const zipEvidence = join(dir, 'evidence.json');
    writeFileSync(zipEvidence, JSON.stringify({ ...trusted, zipSha256: sha(readFileSync(zipPath)) }));
    const zipVerifier = fileURLToPath(new URL('./verify-github-oci-artifact.py', import.meta.url));
    const verifyZip = evidence => execFileSync('python3', [zipVerifier, zipPath, '-'],
      { input: JSON.stringify(evidence), encoding: 'utf8', stdio: 'pipe' });
    const anchored = { ...trusted, zipSha256: sha(readFileSync(zipPath)), images: manifest.images };
    const receipt = JSON.parse(verifyZip({ ...anchored, archives: { forged: true }, approved: true }));
    assert.deepEqual(receipt, { images: manifest.images, archives: manifest.archives });
    const name = IMAGE_NAMES[0];
    const noReceipt = err => err.status !== 0 && err.stdout === '';
    assert.throws(() => verifyZip({ ...anchored, images: { ...manifest.images, [name]: 'forged' } }), noReceipt);
    writeFileSync(join(dir, name + '.oci.tar'), 'tampered');
    execFileSync('python3', ['-c', zipProgram, dir]);
    assert.throws(() => verifyZip({ ...anchored, zipSha256: sha(readFileSync(zipPath)) }), noReceipt);
    writeFileSync(join(dir, name + '.oci.tar'), bytes);
    execFileSync('python3', ['-c', zipProgram, dir]);
    writeFileSync(zipEvidence, JSON.stringify({ ...trusted, zipSha256: '0'.repeat(64) }));
    assert.throws(() => execFileSync('python3', [zipVerifier, zipPath, zipEvidence], { stdio: 'pipe' }));
    execFileSync('python3', ['-c', `import sys,zipfile; z=zipfile.ZipFile(sys.argv[1], 'a'); z.writestr('../escape', 'bad'); z.close()`, zipPath]);
    writeFileSync(zipEvidence, JSON.stringify({ ...trusted, zipSha256: sha(readFileSync(zipPath)) }));
    assert.throws(() => execFileSync('python3', [zipVerifier, zipPath, zipEvidence], { stdio: 'pipe' }));
    execFileSync('python3', ['-c', `
import pathlib, stat, sys, zipfile
path = pathlib.Path(sys.argv[1])
with zipfile.ZipFile(path) as z:
    items = [(i.filename, z.read(i)) for i in z.infolist() if i.filename != '../escape']
with zipfile.ZipFile(path, 'w') as z:
    for name, data in items:
        entry = zipfile.ZipInfo(name)
        if name == 'oci-sidecar.json':
            entry.create_system = 3
            entry.external_attr = (stat.S_IFLNK | 0o777) << 16
        z.writestr(entry, data)
`, zipPath]);
    writeFileSync(zipEvidence, JSON.stringify({ ...trusted, zipSha256: sha(readFileSync(zipPath)) }));
    assert.throws(() => execFileSync('python3', [zipVerifier, zipPath, zipEvidence], { stdio: 'pipe' }));
    assert.throws(() => verifyOciSidecar(dir, { ...trusted, sidecarSha256: '' }));
    assert.throws(() => verifyOciSidecar(dir, { ...trusted, runAttempt: '2' }));
    assert.throws(() => verifyOciSidecar(dir, { ...trusted, candidateRunId: '456' }));
    writeFileSync(join(dir, `${IMAGE_NAMES[0]}.oci.tar`), 'changed');
    assert.throws(() => verifyOciSidecar(dir, trusted), /checksum mismatch/);
    writeFileSync(join(dir, 'oci-sidecar.json'), '{}');
    assert.throws(() => verifyOciSidecar(dir, trusted), /Sidecar checksum mismatch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
