import { createHash, createHmac } from 'node:crypto';
import type { BucketConfig } from '../contracts/config.js';
import type { BucketSample, SourceStatus } from '../contracts/models.js';
import { resolveBucketCredentials } from './config-loader.js';
import { redactLogSecrets } from './ssh-collector.js';

export interface S3CollectorDeps {
  fetch: typeof fetch;
}

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf-8').digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf-8').digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function toAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

export interface SignS3RequestInput {
  method: string;
  url: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  now?: Date;
  payload?: string;
}

export function signS3Request(input: SignS3RequestInput): { url: string; headers: Record<string, string> } {
  const parsed = new URL(input.url);
  const { amzDate, dateStamp } = toAmzDate(input.now ?? new Date());
  const payloadHash = sha256Hex(input.payload ?? '');
  const host = parsed.host;

  const canonicalQuery = [...parsed.searchParams.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const canonicalPath = parsed.pathname
    .split('/')
    .map((seg) => encodeRfc3986(decodeURIComponent(seg)))
    .join('/') || '/';

  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalPath,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${input.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf-8').digest('hex');

  const finalUrl = canonicalQuery ? `${parsed.origin}${parsed.pathname}?${canonicalQuery}` : `${parsed.origin}${parsed.pathname}`;
  return {
    url: finalUrl,
    headers: {
      host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  };
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractFirstTag(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`);
  const m = xml.match(re);
  return m?.[1] !== undefined ? unescapeXml(m[1]) : undefined;
}

function extractAllBlocks(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
  const out: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    if (match[1] !== undefined) {
      out.push(match[1]);
    }
  }
  return out;
}

function buildBucketUrl(endpoint: string, bucket: string, params: Record<string, string>): string {
  const base = endpoint.replace(/\/+$/, '');
  const u = new URL(`${base}/${encodeURIComponent(bucket)}`);
  const query = Object.entries(params)
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');
  return query ? `${u.origin}${u.pathname}?${query}` : `${u.origin}${u.pathname}`;
}

const S3_REQUEST_TIMEOUT_MS = 15_000;

async function s3GetXml(
  deps: S3CollectorDeps,
  cfg: BucketConfig,
  creds: { accessKeyId: string; secretAccessKey: string },
  params: Record<string, string>,
  now: Date,
): Promise<string> {
  const rawUrl = buildBucketUrl(cfg.endpoint, cfg.bucket, params);
  const signed = signS3Request({
    method: 'GET',
    url: rawUrl,
    region: cfg.region,
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    now,
  });
  const response = await deps.fetch(signed.url, {
    method: 'GET',
    headers: signed.headers,
    signal: AbortSignal.timeout(S3_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`S3 request failed with HTTP ${response.status}`);
  }
  return response.text();
}

export async function collectBucketSample(
  deps: S3CollectorDeps,
  cfg: BucketConfig,
  now: Date = new Date(),
): Promise<BucketSample> {
  const startMs = Date.now();
  const checkedAt = now.toISOString();

  try {
    const creds = resolveBucketCredentials(cfg);
    const versioningXml = await s3GetXml(deps, cfg, creds, { versioning: '' }, now);
    const versioning = extractFirstTag(versioningXml, 'Status') ?? 'Disabled';

    let usedBytes = 0;
    let objectCount = 0;

    if (versioning === 'Enabled' || versioning === 'Suspended') {
      let keyMarker: string | undefined;
      let versionIdMarker: string | undefined;
      for (let page = 0; page < 100; page++) {
        const params: Record<string, string> = { versions: '' };
        if (keyMarker) { params['key-marker'] = keyMarker; }
        if (versionIdMarker) { params['version-id-marker'] = versionIdMarker; }
        const xml = await s3GetXml(deps, cfg, creds, params, now);
        for (const block of extractAllBlocks(xml, 'Version')) {
          const size = Number(extractFirstTag(block, 'Size') ?? '0');
          if (Number.isFinite(size)) { usedBytes += size; }
          objectCount++;
        }
        const truncated = extractFirstTag(xml, 'IsTruncated') === 'true';
        if (!truncated) { break; }
        keyMarker = extractFirstTag(xml, 'NextKeyMarker');
        versionIdMarker = extractFirstTag(xml, 'NextVersionIdMarker');
        if (!keyMarker) { break; }
      }
    } else {
      let token: string | undefined;
      for (let page = 0; page < 100; page++) {
        const params: Record<string, string> = { 'list-type': '2' };
        if (token) { params['continuation-token'] = token; }
        const xml = await s3GetXml(deps, cfg, creds, params, now);
        for (const block of extractAllBlocks(xml, 'Contents')) {
          const size = Number(extractFirstTag(block, 'Size') ?? '0');
          if (Number.isFinite(size)) { usedBytes += size; }
          objectCount++;
        }
        const truncated = extractFirstTag(xml, 'IsTruncated') === 'true';
        if (!truncated) { break; }
        token = extractFirstTag(xml, 'NextContinuationToken');
        if (!token) { break; }
      }
    }

    let multipartUploads = 0;
    let multipartBytes = 0;
    let uploadKeyMarker: string | undefined;
    let uploadIdMarker: string | undefined;

    for (let page = 0; page < 20; page++) {
      const params: Record<string, string> = { uploads: '' };
      if (uploadKeyMarker) { params['key-marker'] = uploadKeyMarker; }
      if (uploadIdMarker) { params['upload-id-marker'] = uploadIdMarker; }
      const xml = await s3GetXml(deps, cfg, creds, params, now);
      const uploads = extractAllBlocks(xml, 'Upload');
      for (const upload of uploads) {
        const key = extractFirstTag(upload, 'Key');
        const uploadId = extractFirstTag(upload, 'UploadId');
        if (!key || !uploadId) { continue; }
        multipartUploads++;
        let partMarker: string | undefined;
        for (let pPage = 0; pPage < 20; pPage++) {
          const pParams: Record<string, string> = { uploadId };
          if (partMarker) { pParams['part-number-marker'] = partMarker; }
          const base = cfg.endpoint.replace(/\/+$/, '');
          const rawPartUrl = new URL(`${base}/${encodeURIComponent(cfg.bucket)}/${key.split('/').map(encodeRfc3986).join('/')}`);
          for (const [k, v] of Object.entries(pParams)) {
            rawPartUrl.searchParams.set(k, v);
          }
          const signed = signS3Request({
            method: 'GET',
            url: rawPartUrl.toString(),
            region: cfg.region,
            accessKeyId: creds.accessKeyId,
            secretAccessKey: creds.secretAccessKey,
            now,
          });
          const res = await deps.fetch(signed.url, {
            method: 'GET',
            headers: signed.headers,
            signal: AbortSignal.timeout(S3_REQUEST_TIMEOUT_MS),
          });
          if (!res.ok) { break; }
          const partsXml = await res.text();
          for (const part of extractAllBlocks(partsXml, 'Part')) {
            const sz = Number(extractFirstTag(part, 'Size') ?? '0');
            if (Number.isFinite(sz)) { multipartBytes += sz; }
          }
          if (extractFirstTag(partsXml, 'IsTruncated') !== 'true') { break; }
          partMarker = extractFirstTag(partsXml, 'NextPartNumberMarker');
          if (!partMarker) { break; }
        }
      }
      if (extractFirstTag(xml, 'IsTruncated') !== 'true') { break; }
      uploadKeyMarker = extractFirstTag(xml, 'NextKeyMarker');
      uploadIdMarker = extractFirstTag(xml, 'NextUploadIdMarker');
      if (!uploadKeyMarker) { break; }
    }

    const totalBytes = usedBytes + multipartBytes;
    const quotaPct = cfg.quotaBytes ? Math.round((totalBytes / cfg.quotaBytes) * 1000) / 10 : undefined;
    let thresholdState: 'ok' | 'warn' | 'critical' = 'ok';
    if (quotaPct !== undefined) {
      if (quotaPct >= cfg.critPct) { thresholdState = 'critical'; }
      else if (quotaPct >= cfg.warnPct) { thresholdState = 'warn'; }
    }

    const sourceStatus: SourceStatus = {
      source: 's3',
      targetId: cfg.id,
      status: 'ok',
      checkedAt,
      durationMs: Date.now() - startMs,
    };

    return {
      id: `bucket_${cfg.id}_${checkedAt}`,
      bucketId: cfg.id,
      label: cfg.label,
      collectedAt: checkedAt,
      sourceStatus,
      usedBytes: totalBytes,
      objectCount,
      multipartUploads,
      multipartBytes,
      versioning,
      quotaBytes: cfg.quotaBytes,
      quotaPct,
      thresholdState,
    };
  } catch (err) {
    const sourceStatus: SourceStatus = {
      source: 's3',
      targetId: cfg.id,
      status: 'error',
      checkedAt,
      durationMs: Date.now() - startMs,
      error: redactLogSecrets(err instanceof Error ? err.message : String(err)),
    };
    return {
      id: `bucket_${cfg.id}_${checkedAt}`,
      bucketId: cfg.id,
      label: cfg.label,
      collectedAt: checkedAt,
      sourceStatus,
      usedBytes: 0,
      objectCount: 0,
      multipartUploads: 0,
      multipartBytes: 0,
      versioning: 'Unknown',
      quotaBytes: cfg.quotaBytes,
      thresholdState: 'ok',
    };
  }
}
