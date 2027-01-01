import { readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";

/** Inspect only inert JSON in the registered project. Never import untrusted code. */
export async function readLocalPluginReview(projectRoot: string, slug: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(slug)) {return null;}
  const path = join(await realpath(projectRoot), ".kb", "plugins", slug);
  const pkg = join(path, "package.json");
  const manifest = join(path, "dist", "manifest.json");
  const remote = join(path, "dist", "widgets", "remoteEntry.js");
  try {
    let builtAt = Infinity;
    let finishedAt = 0;
    for (const file of [pkg, manifest, remote]) {
      if (await realpath(file) !== file) {return null;}
      const info = await stat(file);
      if (file !== pkg) {
        builtAt = Math.min(builtAt, info.mtimeMs);
        finishedAt = Math.max(finishedAt, info.mtimeMs);
      }
      if (!info.isFile() || !info.size || (file !== remote && info.size > 1_048_576)) {return null;}
    }
    const { name, version } = JSON.parse(await readFile(pkg, "utf8"));
    const data = JSON.parse(await readFile(manifest, "utf8"));
    if (typeof name !== "string" || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(name)
      || name.split("/").at(-1) !== slug || typeof version !== "string" || !version
      || data.schema !== "kb.plugin/3" || data.id !== name || data.version !== version) {return null;}
    const route = data.studio?.pages?.[0]?.route;
    if (typeof route !== "string" || !/^\/p\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(route)) {return null;}
    return { id: name, version, path, route, builtAt, finishedAt, permissions: data.permissions ?? {} };
  } catch {
    return null;
  }
}
