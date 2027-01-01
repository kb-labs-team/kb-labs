import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { FILESYSTEM_CONFIG } from '../../config.js';
import { validatePath } from '../../utils.js';

const file = z.object({ path: z.string().max(240), content: z.string() });
const batch = file.extend({ additionalFiles: z.array(file.strict()).min(1).max(5) });
const source = /^\.kb\/plugins\/([a-z0-9][a-z0-9-]*)\/src\/(?:[\w-]+\/)*[\w-][\w.-]*\.(?:[cm]?[jt]sx?|json|css|scss|md)$/;
const invalid = { error: 'Use 2–6 distinct, unlinked source files under one .kb/plugins/<slug>/src/ directory, with project-relative paths and content.' };

/** Shared by the authority and executor. Never trust a previous filesystem check across a human decision. */
export function pluginSourceBatch(root: string | undefined, input: Record<string, unknown>) {
  const extras = input.additionalFiles;
  if (extras === undefined || (Array.isArray(extras) && !extras.length)) { return undefined; }
  const parsed = batch.safeParse(input);
  if (!parsed.success || !root) { return invalid; }
  const { additionalFiles, ...first } = parsed.data;
  const files = [first, ...additionalFiles];
  const slug = source.exec(first.path)?.[1];
  if (!slug) { return invalid; }
  const paths = new Set<string>();
  let size = 0;
  try {
    const base = realpathSync(root);
    for (const { path, content } of files) {
      if (source.exec(path)?.[1] !== slug || paths.has(path.toLowerCase())) { return invalid; }
      paths.add(path.toLowerCase());
      size += Buffer.byteLength(content);
      if (size > FILESYSTEM_CONFIG.maxWriteSize) {
        return { error: 'Source batch exceeds ' + FILESYSTEM_CONFIG.maxWriteSize + ' bytes. Split the files into separate requests.' };
      }
      const checked = validatePath(base, path, { blockInternalKbState: true });
      if (!checked.valid || checked.resolved !== join(base, path)) { return invalid; }
      let current = base;
      for (const part of path.split('/')) {
        current = join(current, part);
        const stat = lstatSync(current, { throwIfNoEntry: false });
        if (!stat) { break; }
        if (current === checked.resolved
          ? !stat.isFile() || stat.nlink !== 1 || stat.size > FILESYSTEM_CONFIG.maxWriteSize
          : !stat.isDirectory()) { return invalid; }
      }
    }
    return { files, base };
  } catch { return invalid; }
}
