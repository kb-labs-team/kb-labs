import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export function cachedArtifactPath(root: string, sha256: string): string {
  return path.join(root, 'sha256', `${sha256}.tgz`);
}

export async function readCachedArtifact(root: string | undefined, sha256: string): Promise<Buffer | undefined> {
  if (!root || !/^[a-f0-9]{64}$/.test(sha256)) { return undefined; }
  try { return await fs.readFile(cachedArtifactPath(root, sha256)); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') { return undefined; }
    throw error;
  }
}

export async function writeCachedArtifact(root: string | undefined, sha256: string, content: Buffer): Promise<void> {
  if (!root || !/^[a-f0-9]{64}$/.test(sha256)) { return; }
  const file = cachedArtifactPath(root, sha256);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(file, content, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') { throw error; }
  }
}
