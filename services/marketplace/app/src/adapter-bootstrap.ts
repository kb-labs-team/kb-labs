import type { Readable, Writable } from 'node:stream';
import * as path from 'node:path';
import { createErrorEnvelope, ErrorEnvelopeError, toErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import type { MarketplaceBootstrapRequest, MarketplaceBootstrapResult } from '@kb-labs/marketplace-contracts';

const MAX_BOOTSTRAP_REQUEST_BYTES = 1024 * 1024;

export interface AdapterBootstrapCommandOptions {
  args: string[];
  cwd: string;
  stdin: Readable;
  stdout: Writable;
  createService: (platformRoot: string) => Promise<{ bootstrapAdapters(request: MarketplaceBootstrapRequest): Promise<MarketplaceBootstrapResult> }>;
}

/** Execute the Marketplace preactivation protocol without opening the daemon or Gateway. */
export async function runAdapterBootstrapCommand(options: AdapterBootstrapCommandOptions): Promise<number> {
  if (options.args.length !== 2 || options.args[0] !== 'bootstrap-adapters' || options.args[1] !== '--json') {
    await writeEnvelope(options.stdout, {
      ok: false,
      error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
        details: { field: 'arguments' },
        message: 'Expected: marketplace-app bootstrap-adapters --json',
      }),
    });
    return 1;
  }

  try {
    const request = await readRequest(options.stdin);
    validateRequestShape(request);
    const service = await options.createService(options.cwd);
    const data = await service.bootstrapAdapters(request);
    await writeEnvelope(options.stdout, { ok: true, data });
    return 0;
  } catch (error) {
    await writeEnvelope(options.stdout, { ok: false, error: toErrorEnvelope(error) });
    return 1;
  }
}

async function readRequest(stream: Readable): Promise<MarketplaceBootstrapRequest> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += value.length;
    if (bytes > MAX_BOOTSTRAP_REQUEST_BYTES) {
      throw new Error('Marketplace bootstrap request exceeds the maximum size.');
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as MarketplaceBootstrapRequest;
  } catch {
    throw new Error('Marketplace bootstrap request must be valid JSON.');
  }
}

function validateRequestShape(value: MarketplaceBootstrapRequest): void {
  if (!value || value.schema !== 'kb.marketplace.bootstrap/v1' || !Array.isArray(value.adapters) ||
    (value.adapters.length === 0 && (!Array.isArray(value.preservedEntries) || value.preservedEntries.length === 0)) ||
    !Array.isArray(value.sealedArtifacts) || value.sealedArtifacts.length === 0 ||
    !Array.isArray(value.platformRuntimeArtifacts) ||
    typeof value.platformRuntimeCacheRoot !== 'string' || !path.isAbsolute(value.platformRuntimeCacheRoot) ||
    !value.pnpm || typeof value.pnpm.node !== 'string' || typeof value.pnpm.script !== 'string') {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      details: { field: 'marketplaceBootstrap' }, message: 'Marketplace bootstrap request is malformed.',
    }));
  }
}

async function writeEnvelope(stream: Writable, envelope: unknown): Promise<void> {
  const line = `${JSON.stringify(envelope)}\n`;
  if (!stream.write(line)) {
    await new Promise<void>((resolve, reject) => {
      stream.once('drain', resolve);
      stream.once('error', reject);
    });
  }
}
