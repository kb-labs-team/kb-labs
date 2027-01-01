import { access, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installedProjectRuntimeEntry } from './installed_project_runtime.mjs'

// Real-wire malformed HTTP 502 probe for S-045.12.
// Launches the installed `setupProjectMcp` (McpDaemonServer) with its
// `serviceTransport.services.workflow` pointed at a live `netproxy` URL that
// returns raw malformed HTML HTTP 502 on POST /api/v1/crons/*, then sends a
// real JSON-RPC `tools/call` (`workflow__workflow_crons_enable`) over HTTP.
const [platformRoot, projectRoot, projectId, workflowProxyUrl, publicGatewayUrl] = process.argv.slice(2)
if (!platformRoot || !projectRoot || !projectId || !workflowProxyUrl || !publicGatewayUrl) {
  throw new Error('Usage: project_runtime_mcp_malformed_502.mjs <platformRoot> <projectRoot> <projectId> <workflowProxyUrl> <publicGatewayUrl>')
}

const runtimeEntry = await installedProjectRuntimeEntry(platformRoot)
const runtimeDir = dirname(dirname(await realpath(runtimeEntry)))
const req = createRequire(runtimeEntry)
const resolvers = [req]
const extraRoots = []
for (const anchor of ['@kb-labs/core-runtime', '@kb-labs/mcp-app']) {
  try {
    const anchorPkg = req.resolve(`${anchor}/package.json`)
    resolvers.push(createRequire(anchorPkg))
    const anchorDir = dirname(await realpath(anchorPkg))
    extraRoots.push(join(anchorDir, 'node_modules'), dirname(dirname(anchorDir)))
  } catch {}
}
const dependency = async (name, entry = 'index.js') => {
  const pkgId = `@kb-labs/${name}/package.json`
  for (const resolver of resolvers) {
    try {
      const pkgPath = await realpath(resolver.resolve(pkgId))
      const file = join(dirname(pkgPath), 'dist', entry)
      await access(file)
      return import(pathToFileURL(file).href)
    } catch {}
  }
  const roots = [
    join(runtimeDir, 'node_modules'),
    dirname(dirname(runtimeDir)),
    ...extraRoots,
    join(platformRoot, 'node_modules'),
  ]
  for (const root of roots) {
    const file = join(root, '@kb-labs', name, 'dist', entry)
    try { await access(file) } catch { continue }
    return import(pathToFileURL(file).href)
  }
  const pnpmDirs = [
    join(platformRoot, 'node_modules', '.pnpm'),
    join(platformRoot, 'current', 'node_modules', '.pnpm'),
    dirname(dirname(dirname(runtimeDir))),
  ]
  const pnpmPrefix = `@kb-labs+${name}@`
  for (const pnpmDir of pnpmDirs) {
    let entries
    try { entries = await readdir(pnpmDir) } catch { continue }
    for (const entryName of entries) {
      if (!entryName.startsWith(pnpmPrefix)) continue
      const file = join(pnpmDir, entryName, 'node_modules', '@kb-labs', name, 'dist', entry)
      try { await access(file) } catch { continue }
      return import(pathToFileURL(file).href)
    }
  }
  throw new Error(`Installed project runtime dependency not found: ${name}/${entry}`)
}

const { createContextLogger, createProcessRootLogContext } = await dependency('core-platform')
const { NoOpLogger } = await dependency('core-platform', 'noop/index.js')
const { InMemoryCache, createInMemoryDocumentDatabase } = await dependency('core-platform', 'inmemory/index.js')
const { openCatalog } = await dependency('core-registry')
const { setupProjectMcp } = await dependency('mcp-app', 'project-module.js')
const { HttpServiceTransport } = await dependency('shared-http', 'service-transport.js')
const { DEFAULT_PROJECT_MODULES } = await import(pathToFileURL(join(runtimeDir, 'dist/index.js')).href)

const workflowModule = DEFAULT_PROJECT_MODULES.find(module => module.manifest.id === 'workflow')
if (!workflowModule || !Array.isArray(workflowModule.operations) || workflowModule.operations.length === 0) {
  throw new Error('Installed project runtime is missing workflow module operations')
}

process.env.KB_MCP_AUTH_MODE = 'local'
process.env.KB_MCP_LOCAL_AUTH = 'optional'
delete process.env.KB_SECURED_MODE
delete process.env.KB_TOPOLOGY
delete process.env.GATEWAY_PUBLIC_URL
process.env.KB_GATEWAY_URL = publicGatewayUrl

const transport = new HttpServiceTransport({
  services: { workflow: { url: workflowProxyUrl } },
  offset: 0,
})
const cache = new InMemoryCache()
const docs = createInMemoryDocumentDatabase()
const logger = createContextLogger(
  new NoOpLogger(),
  createProcessRootLogContext({
    applicationId: 'mcp-502-probe',
    serviceId: 'mcp',
    instanceId: String(process.pid),
    layer: 'service',
  }),
)
const platform = {
  analytics: { track: async () => undefined },
  cache,
  documentDatabase: docs,
  logger,
  getAdapter: (name) => (name === 'serviceTransport' ? transport : undefined),
}

const tempCatalogDir = await mkdtemp(join(tmpdir(), 'kb-journey-mcp-502-'))
const catalog = await openCatalog({ platformRoot, projectRoot: tempCatalogDir }, {})
let boundPort = 0
let stop = async () => {}

try {
  stop = await setupProjectMcp(
    {
      port: 0,
      host: '127.0.0.1',
      logger,
      platform,
      projectRoot,
      projectId,
      platformRoot,
      runtime: { catalog, effectiveConfig: {} },
      publishListenAddress: async ({ port }) => { boundPort = port },
    },
    [workflowModule.manifest],
    { operations: workflowModule.operations },
  )
  if (!boundPort) {
    throw new Error('setupProjectMcp did not publish a listening port')
  }
  const response = await fetch(`http://127.0.0.1:${boundPort}/`, {
    method: 'POST',
    signal: AbortSignal.timeout(30000),
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 4517,
      method: 'tools/call',
      params: {
        name: 'workflow__workflow_crons_enable',
        arguments: { id: 'journey-cron' },
      },
    }),
  })
  const body = await response.text()
  console.log(JSON.stringify({ status: response.status, body }))
} finally {
  try { await stop() } finally {
    await transport.destroy().catch(() => {})
    await catalog.dispose?.().catch(() => {})
    await rm(tempCatalogDir, { recursive: true, force: true })
  }
}
