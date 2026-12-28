import { parseViewerInput } from '../validation.js';
import { viewerConvertQuerySchema } from '../schemas.js';
import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { unzipSync } from 'fflate';
import { resolveSourceRoot, resolveInside, ViewerInputError } from '../../core/index.js';
import { inspectZipSecurity } from '../zip-guard.js';

const execFileAsync = promisify(execFile);

const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const MAX_OFFICE_BYTES = 30 * 1024 * 1024;
const MAX_DOCX_ENTRIES = 1000;
const MAX_DOCX_TOTAL_BYTES = 100 * 1024 * 1024;
const MAX_XML_ENTRIES = 500;
const MAX_XML_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_COMPRESSION_RATIO = 100;
export const LIBREOFFICE_TIMEOUT_MS = 60_000;

/**
 * audit: F-PL-03 — Build hardened LibreOffice headless conversion arguments
 * with an isolated UserInstallation profile directory.
 */
export function buildLibreOfficeArgs(
  profileDir: string,
  outDir: string,
  sourcePath: string,
): string[] {
  return [
    '--headless',
    '--norestore',
    '--nolockcheck',
    '--nodefault',
    '--nofirststartwizard',
    '--nologo',
    `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
    '--convert-to',
    'pdf',
    '--outdir',
    outDir,
    sourcePath,
  ];
}
const UNSAFE_XML_PATTERN =
  /<!DOCTYPE\b|<!ENTITY\b|xi:include\b|TargetMode\s*=\s*["']External["']|\b(?:INCLUDETEXT|INCLUDEPICTURE|DDEAUTO|DDE)\b/i;

function decodeXmlNumericEntities(xml: string): string {
  return xml
    .replace(/&#x([0-9a-f]+);?/gi, (_match, hex: string) => {
      const codePoint = Number.parseInt(hex, 16);
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : '';
    })
    .replace(/&#([0-9]+);?/g, (_match, dec: string) => {
      const codePoint = Number.parseInt(dec, 10);
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : '';
    });
}

export function validateOfficeDocumentBytes(extension: string, bytes: Buffer): void {
  const ext = extension.toLowerCase();
  if (ext !== '.doc' && ext !== '.docx') {
    throw new ViewerInputError('Only .doc and .docx office documents can be converted');
  }
  if (ext === '.doc') {
    if (bytes.length < OLE_MAGIC.length || !bytes.subarray(0, OLE_MAGIC.length).equals(OLE_MAGIC)) {
      throw new ViewerInputError('Invalid .doc file header');
    }
    return;
  }
  if (bytes.length < ZIP_MAGIC.length || !bytes.subarray(0, ZIP_MAGIC.length).equals(ZIP_MAGIC)) {
    throw new ViewerInputError('Invalid .docx file header');
  }
  inspectZipSecurity(bytes, {
    maxEntries: MAX_DOCX_ENTRIES,
    maxFileBytes: MAX_OFFICE_BYTES,
    maxTotalBytes: MAX_DOCX_TOTAL_BYTES,
    maxCompressionRatio: MAX_COMPRESSION_RATIO,
    rejectDuplicates: true,
  });
  let xmlTotalBytes = 0;
  let xmlEntryCount = 0;
  let xmlFiles: Record<string, Uint8Array>;
  try {
    xmlFiles = unzipSync(bytes, {
      filter(info) {
        const lowerName = info.name.toLowerCase();
        if (!lowerName.endsWith('.rels') && !lowerName.endsWith('.xml')) {
          return false;
        }
        xmlEntryCount += 1;
        if (xmlEntryCount > MAX_XML_ENTRIES) {
          throw new ViewerInputError('Office document XML metadata exceeds limits');
        }
        xmlTotalBytes += info.originalSize;
        if (xmlTotalBytes > MAX_XML_TOTAL_BYTES) {
          throw new ViewerInputError('Office document XML metadata exceeds limits');
        }
        return true;
      },
    });
  } catch (error) {
    if (error instanceof ViewerInputError) {
      throw error;
    }
    throw new ViewerInputError('Invalid .docx archive structure');
  }
  let actualXmlBytes = 0;
  for (const data of Object.values(xmlFiles)) {
    actualXmlBytes += data.byteLength;
    if (actualXmlBytes > MAX_XML_TOTAL_BYTES) {
      throw new ViewerInputError('Office document XML metadata exceeds limits');
    }
    const rawXml = Buffer.from(data).toString('utf8');
    const decodedXml = decodeXmlNumericEntities(rawXml);
    if (UNSAFE_XML_PATTERN.test(rawXml) || UNSAFE_XML_PATTERN.test(decodedXml)) {
      throw new ViewerInputError('Office document contains external links or unsafe XML entities');
    }
  }
}

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<{ path: string; source?: string }>) {
    const query = parseViewerInput(viewerConvertQuerySchema, input.query ?? {});
    const relative = query.path;
    const root = await resolveSourceRoot(ctx.cwd, query.source);
    const source = await resolveInside(root, relative);
    const ext = path.extname(source).toLowerCase();
    if (ext !== '.doc' && ext !== '.docx') {
      throw new ViewerInputError('Only .doc and .docx office documents can be converted');
    }
    const sourceStat = await stat(source);
    if (!sourceStat.isFile() || sourceStat.size > MAX_OFFICE_BYTES) {
      throw new ViewerInputError('Office documents larger than 30 MB cannot be converted');
    }
    const sourceBytes = await readFile(source);
    validateOfficeDocumentBytes(ext, sourceBytes);
    const temp = await mkdtemp(path.join(os.tmpdir(), 'kb-viewer-'));
    const profileDir = path.join(temp, `profile-${randomUUID()}`);
    const sanitizedEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: temp,
      TMPDIR: temp,
      LANG: 'C.UTF-8',
    };
    try {
      await execFileAsync(
        'soffice',
        buildLibreOfficeArgs(profileDir, temp, source),
        {
          timeout: LIBREOFFICE_TIMEOUT_MS,
          killSignal: 'SIGKILL',
          maxBuffer: 4 * 1024 * 1024,
          env: sanitizedEnv,
        },
      );
      const pdfPath = path.join(temp, `${path.basename(source, path.extname(source))}.pdf`);
      const pdfStat = await stat(pdfPath);
      if (pdfStat.size > 40 * 1024 * 1024) {throw new Error('Converted PDF exceeds 40 MB');}
      return { path: relative, pdfName: path.basename(pdfPath), data: (await readFile(pdfPath)).toString('base64') };
    } catch (error) {
      const message = error instanceof Error && error.message.includes('ENOENT')
        ? 'LibreOffice (soffice) is not available in this Studio runtime'
        : 'Could not convert this office document to PDF';
      throw new Error(message, { cause: error });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
});
