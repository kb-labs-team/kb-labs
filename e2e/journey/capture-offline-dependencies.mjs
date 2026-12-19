import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL as fileUrl } from 'node:url';
import { load } from 'js-yaml';

const digest = (bytes, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding);

export function lockedExternalPackages(lock) {
  if (String(lock.lockfileVersion) !== '9.0') throw new Error('Expected pnpm lockfile version 9');
  return Object.entries(lock.packages ?? {}).flatMap(([key, entry]) => {
    const split = key.lastIndexOf('@');
    if (split < 1) throw new Error('Invalid lock package');
    const name = key.slice(0, split), version = key.slice(split + 1);
    if (name.startsWith('@kb-labs/')) return [];
    if (!/^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+$/.test(name) ||
        !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version) ||
        !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(entry.resolution?.integrity ?? ''))
      throw new Error('Unsupported lock resolution: ' + key);
    return [{ name, version, integrity: entry.resolution.integrity }];
  });
}

export async function captureOfflineDependencies(lockPath, output, fetchImpl = fetch, options = {}) {
  const limits = { concurrency: 4, maxTotalBytes: 4 * 1024 ** 3, reserveBytes: 2 * 1024 ** 3,
    maxMetadataBytes: 128 * 1024 ** 2, maxTarballBytes: 256 * 1024 ** 2, timeoutMs: 30000,
    maxAttempts: 3, retryBaseDelayMs: 500, ...options };
  if (!Number.isInteger(limits.concurrency) || limits.concurrency < 1 || limits.concurrency > 16)
    throw new Error('Invalid capture concurrency');
  const lockBytes = await readFile(lockPath);
  const packages = lockedExternalPackages(load(lockBytes.toString()));
  await mkdir(output, { recursive: false, mode: 0o700 });
  const disk = await statfs(output);
  const availableBytes = Number(disk.bavail) * Number(disk.bsize);
  const requiredBytes = limits.reserveBytes + limits.maxTotalBytes;
  if (availableBytes < requiredBytes) {
    const toMiB = bytes => (bytes / (1024 ** 2)).toFixed(1);
    throw new Error(`Insufficient free space for capture quota (available: ${toMiB(availableBytes)} MiB, required: ${toMiB(requiredBytes)} MiB)`);
  }
  const controller = new AbortController();
  let total = 0, next = 0;
  const rows = new Array(packages.length);
  const packuments = new Map();
  async function request(url, maxBytes) {
    for (let attempt = 1; attempt <= limits.maxAttempts; attempt += 1) {
      if (controller.signal.aborted) throw controller.signal.reason ?? new Error('Capture aborted');
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(limits.timeoutMs)]);
        const response = await fetchImpl(url, { redirect: 'error', signal });
        if (!response.ok) {
          const status = response.status;
          const retryable = status === 429 || (status >= 500 && status < 600);
          throw Object.assign(new Error(`Registry request failed (HTTP ${status ?? 'unknown'})`), { retryable });
        }
        if (!response.body) {
          throw Object.assign(new Error('Registry request failed: empty response body'), { retryable: false });
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > maxBytes) {
            const quotaError = Object.assign(new Error('Response exceeds capture quota'), { retryable: false });
            controller.abort(quotaError);
            throw quotaError;
          }
          chunks.push(Buffer.from(chunk));
        }
        return Buffer.concat(chunks);
      } catch (error) {
        if (controller.signal.aborted || error?.retryable === false || attempt >= limits.maxAttempts) {
          throw error;
        }
        const delayMs = limits.retryBaseDelayMs * (2 ** (attempt - 1));
        if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  }
  function fetchPackument(name) {
    let pending = packuments.get(name);
    if (!pending) {
      pending = request('https://registry.npmjs.org/' + encodeURIComponent(name), limits.maxMetadataBytes)
        .then(buffer => JSON.parse(buffer.toString()));
      packuments.set(name, pending);
    }
    return pending;
  }
  async function worker() {
    while (next < packages.length) {
      const index = next++;
      const { name, version, integrity } = packages[index];
      const metadata = await fetchPackument(name);
      const record = metadata.versions?.[version];
      const publishedAt = metadata.time?.[version];
      if (record?.name !== name || record?.version !== version || record.dist?.integrity !== integrity ||
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(publishedAt ?? ''))
        throw new Error('Registry metadata differs from lock: ' + name + '@' + version);
      const url = new URL(record.dist.tarball);
      if (url.protocol !== 'https:' || url.hostname !== 'registry.npmjs.org' || url.username || url.password)
        throw new Error('Unexpected tarball origin');
      const bytes = await request(url, limits.maxTarballBytes);
      if ('sha512-' + digest(bytes, 'sha512', 'base64') !== integrity) throw new Error('Tarball integrity mismatch');
      const stem = digest(Buffer.from(name + '@' + version));
      const tarball = stem + '.tgz', metadataFile = stem + '.json';
      const compact = Buffer.from(JSON.stringify({ name, time: { [version]: publishedAt },
        versions: { [version]: { dist: { integrity } } } }));
      total += bytes.length + compact.length;
      if (total > limits.maxTotalBytes) throw new Error('Total capture quota exceeded');
      await writeFile(join(output, tarball), bytes, { flag: 'wx', mode: 0o600 });
      await writeFile(join(output, metadataFile), compact, { flag: 'wx', mode: 0o600 });
      rows[index] = { name, version, integrity, publishedAt, tarball, metadata: metadataFile, metadataSha256: digest(compact) };
    }
  }
  const workers = Array.from({ length: limits.concurrency }, () => worker().catch(error => {
    controller.abort();
    throw error;
  }));
  const results = await Promise.allSettled(workers);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  const manifest = Buffer.from(JSON.stringify({ packages: rows }));
  if (total + manifest.length > limits.maxTotalBytes) throw new Error('Manifest exceeds capture quota');
  await writeFile(join(output, 'manifest.json'), manifest, { flag: 'wx', mode: 0o600 });
  return { lockSha256: digest(lockBytes), manifestSha256: digest(manifest), packages: rows.length };
}

if (process.argv[1] && import.meta.url === fileUrl(process.argv[1]).href) {
  const [lock, output] = process.argv.slice(2);
  if (!lock || !output) throw new Error('Usage: capture-offline-dependencies.mjs <lock> <empty-output-directory>');
  console.log(JSON.stringify(await captureOfflineDependencies(lock, output)));
}
