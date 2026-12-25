import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createNodeConfig, resolveEntryFromExports } from './node.js'

/**
 * Create a standardized tsup config for KB Labs plugins.
 *
 * Platform invariants enforced by default:
 * - Additively merges caller `external` with `@kb-labs/*` and `node_modules`.
 * - Scopes `dts.entry` to published `package.json#exports` + `kb.manifest` so
 *   internal CLI/REST/WS handler entry points do not duplicate the full type
 *   graph inside tsup's DTS worker.
 * - Keeps `dts.resolve: false` unless a caller explicitly opts in (e.g.
 *   standalone scaffolded plugins).
 * - Selects `tsconfig.build.json` when present, falling back to `tsconfig.json`.
 * - Preserves `emitManifestJson` via `composeOnSuccess`.
 */
export function createPluginConfig(overrides = {}) {
  const cwd = process.cwd()
  const defaultTsconfig = existsSync(join(cwd, 'tsconfig.build.json'))
    ? 'tsconfig.build.json'
    : 'tsconfig.json'
  const publishedEntries = resolveEntryFromExports(cwd)

  const { dts: overrideDts, tsconfig, ...rest } = overrides
  let dts
  if (typeof overrideDts === 'boolean') {
    dts = overrideDts
  } else if (overrideDts && typeof overrideDts === 'object' && !Array.isArray(overrideDts)) {
    dts = {
      resolve: false,
      entry: publishedEntries,
      ...overrideDts,
    }
  } else {
    dts = {
      resolve: false,
      entry: publishedEntries,
    }
  }

  return createNodeConfig({
    tsconfig: tsconfig ?? defaultTsconfig,
    ...rest,
    dts,
  })
}

export default createPluginConfig()
