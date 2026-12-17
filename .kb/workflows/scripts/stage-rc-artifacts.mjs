import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Keep the verified handoff on one filesystem so a single rename exposes it.
export async function stageRcArtifacts(dir, intent, download, verify) {
  if (existsSync(dir)) throw new Error('RC candidate directory already exists: ' + dir);
  mkdirSync(dirname(dir), { recursive: true });
  const temp = mkdtempSync(join(dirname(dir), '.rc-download-'));
  try {
    const save = async (id, filename) => {
      const path = join(temp, filename);
      const fd = openSync(path, 'wx', 0o600);
      try { await download(id, fd); }
      finally { closeSync(fd); }
      return path;
    };
    const platform = await save(intent.artifactId, 'platform.zip');
    const oci = await save(intent.ociArtifactId, 'oci.zip');
    const marketplace = await save(intent.marketplaceArtifactId, 'marketplace.zip');
    const smoke = await save(intent.smokeArtifactId, 'smoke.zip');
    await verify(platform, oci, marketplace, smoke);
    writeFileSync(join(temp, 'release-intent.json'), JSON.stringify(intent, null, 2), { flag: 'wx', mode: 0o600 });
    renameSync(temp, dir);
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}
