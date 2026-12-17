import { realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

// pnpm places host dependencies beside the real package in its store.
export async function installedProjectRuntimeEntry(platformRoot) {
  const hostPackage = await realpath(join(platformRoot, 'node_modules/@kb-labs/host-app/package.json'))
  return createRequire(hostPackage).resolve('@kb-labs/project-runtime-app/bin')
}
