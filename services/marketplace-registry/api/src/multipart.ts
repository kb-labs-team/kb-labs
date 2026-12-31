import type { FastifyRequest } from 'fastify';

export interface MultipartResult {
  tarball: Buffer | null;
  fields: Record<string, string>;
}

const DEFAULT_MAX_TARBALL_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_FIELD_BYTES = 512 * 1024;

function rejectMultipart(code: 'TARBALL_TOO_LARGE' | 'INVALID_METADATA', message: string): never {
  throw Object.assign(new Error(message), { code, statusCode: 422 });
}

/**
 * Parse a multipart/form-data request with strict byte/file/field bounds.
 * Expects at most one 'tarball' file field and bounded metadata string fields.
 */
export async function parseMultipart(
  req: FastifyRequest,
  maxTarballBytes: number = DEFAULT_MAX_TARBALL_BYTES,
): Promise<MultipartResult> {
  const parts = (req as any).parts?.() as AsyncIterable<any> | undefined;
  if (!parts) {
    return { tarball: null, fields: {} };
  }

  let tarball: Buffer | null = null;
  let fileCount = 0;
  const fields: Record<string, string> = {};

  for await (const part of parts) {
    if (part.file) {
      fileCount += 1;
      if (fileCount > 1) {
        part.file.destroy();
        rejectMultipart('INVALID_METADATA', 'Multipart upload accepts at most one tarball file.');
      }
      if (part.fieldname !== 'tarball') {
        part.file.destroy();
        rejectMultipart('INVALID_METADATA', `Unexpected file field "${String(part.fieldname)}".`);
      }
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of part.file) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxTarballBytes) {
          part.file.destroy();
          rejectMultipart(
            'TARBALL_TOO_LARGE',
            `Tarball exceeds maximum allowed upload size (${maxTarballBytes} bytes).`,
          );
        }
        chunks.push(buf);
      }
      if (part.file.truncated) {
        rejectMultipart(
          'TARBALL_TOO_LARGE',
          `Tarball exceeds maximum allowed upload size (${maxTarballBytes} bytes).`,
        );
      }
      tarball = Buffer.concat(chunks);
    } else {
      if (part.valueTruncated) {
        rejectMultipart(
          'INVALID_METADATA',
          `Multipart field "${String(part.fieldname)}" exceeds ${DEFAULT_MAX_FIELD_BYTES} bytes.`,
        );
      }
      const value = typeof part.value === 'string' ? part.value : String(part.value ?? '');
      if (Buffer.byteLength(value, 'utf8') > DEFAULT_MAX_FIELD_BYTES) {
        rejectMultipart(
          'INVALID_METADATA',
          `Multipart field "${String(part.fieldname)}" exceeds ${DEFAULT_MAX_FIELD_BYTES} bytes.`,
        );
      }
      fields[part.fieldname] = value;
    }
  }

  return { tarball, fields };
}
