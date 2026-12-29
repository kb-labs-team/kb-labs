import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { installedProjectRuntimeEntry } from './installed_project_runtime.mjs'
import { access, mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
// Resolve dependencies beside the installed runtime package in its package manager store.
const platformRoot = process.argv.at(-1)
const runtimeEntry = await installedProjectRuntimeEntry(platformRoot)
const runtimeDir = dirname(dirname(await realpath(runtimeEntry)))
const dependency = async (name, entry = 'index.js') => {
  const roots = [join(runtimeDir, 'node_modules'), dirname(dirname(runtimeDir)),
    join(platformRoot, 'node_modules')]
  for (const root of roots) {
    const file = join(root, '@kb-labs', name, 'dist', entry)
    try { await access(file) } catch { continue }
    return import(pathToFileURL(file).href)
  }
  throw new Error(`Installed project runtime dependency not found: ${name}/${entry}`)
}
const { canonicalizeProjectPath, createProjectRegistry, deriveProjectId } = await dependency('core-project-registry')
const { resetPlatformRuntime } = await dependency('core-runtime')
const { buildServiceTools, mcpToolName } = await dependency('mcp-app', 'project-module.js')
const { runHost } = await dependency('shared-daemon')
const { createProjectRuntimeConfig, DEFAULT_PROJECT_MODULES, RUNTIME_TOKEN_HEADER } =
  await import(pathToFileURL(join(runtimeDir, 'dist/index.js')).href)

const modules = DEFAULT_PROJECT_MODULES.filter(module => module.manifest.id !== 'workflow')

async function serve(projectRoot, kbHome, launcherPath, parentPid, token) {
  // A killed Journey process must not leave the runtime or its temporary directory behind.
  const watchdog = setInterval(async () => {
    try { process.kill(parentPid, 0) } catch {
      await rm(dirname(projectRoot), { recursive: true, force: true })
      process.exit(1)
    }
  }, 1000)
  watchdog.unref()
  const canonicalRoot = await canonicalizeProjectPath(projectRoot)
  await createProjectRegistry({ root: kbHome }).add(canonicalRoot)
  resetPlatformRuntime()
  await runHost(await createProjectRuntimeConfig({
    projectRoot: canonicalRoot,
    projectId: deriveProjectId(canonicalRoot),
    listen: { host: '127.0.0.1', port: 0 },
    token,
    modules,
    moduleUrl: pathToFileURL(runtimeEntry).href,
    onReady: address => { process.stdout.write(`KB_MCP_READY:${address.port}\n`) },
  }))
}

async function probe(port, token) {
  const expected = buildServiceTools(modules.map(module => module.manifest)).map(tool => tool.name).sort()
  const prefixes = DEFAULT_PROJECT_MODULES.map(module => mcpToolName(module.manifest.id, ''))
  const workflowPrefix = mcpToolName('workflow', '')
  const omittedWorkflowTools = buildServiceTools(DEFAULT_PROJECT_MODULES.map(module => module.manifest))
    .filter(tool => tool.name.startsWith(workflowPrefix)).length
  if (!omittedWorkflowTools) throw new Error('full runtime has no workflow tools to omit')
  const response = await fetch(`http://127.0.0.1:${port}/mcp/`, {
    method: 'POST',
    signal: AbortSignal.timeout(30000),
    headers: {
      [RUNTIME_TOKEN_HEADER]: token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
  if (response.status !== 200) throw new Error(`tools/list returned HTTP ${response.status}`)
  const frame = (await response.text()).split('\ndata: ')[1]?.trim()
  if (!frame) throw new Error('tools/list returned no JSON-RPC frame')
  const tools = JSON.parse(frame)?.result?.tools
  if (!Array.isArray(tools)) throw new Error('tools/list returned no tool array')
  const served = tools.map(tool => tool?.name)
    .filter(name => typeof name === 'string' && prefixes.some(prefix => name.startsWith(prefix))).sort()
  if (JSON.stringify(served) !== JSON.stringify(expected)) {
    throw new Error(`generated service catalog mismatch: expected=${JSON.stringify(expected)} served=${JSON.stringify(served)}`)
  }
  if (tools.some(tool => typeof tool?.name === 'string' && tool.name.startsWith(workflowPrefix))) {
    throw new Error('runtime exposed workflow service tools although the workflow module was omitted')
  }
  return { ok: true, serviceTools: served.length, expectedServiceTools: expected.length,
    omittedWorkflowTools, workflowTools: 0 }
}

async function runProbe() {
  const token = randomBytes(32).toString('hex')
  const rootDir = await mkdtemp(join(tmpdir(), 'kb-journey-mcp-no-workflow-'))
  const projectRoot = join(rootDir, 'project')
  const kbHome = join(rootDir, 'kb-home')
  const launcherPath = join(rootDir, 'bin.js')
  let child
  let closed
  try {
    await mkdir(join(projectRoot, '.kb'), { recursive: true })
    await mkdir(kbHome, { recursive: true })
    await writeFile(launcherPath, '')
    await writeFile(join(projectRoot, '.kb', 'kb.config.json'), JSON.stringify({
      platform: { deployment: { topology: 'local' }, adapters: {} },
    }))
    await writeFile(join(projectRoot, '.kb-platform-launch.json'), JSON.stringify({
      launchers: [relative(projectRoot, launcherPath)],
    }))
    const env = {
      ...process.env,
      HOME: rootDir, USERPROFILE: rootDir, KB_HOME: kbHome,
      KB_PROJECT_ROOT: projectRoot, KB_MCP_AUTH_MODE: 'local', KB_MCP_LOCAL_AUTH: 'optional', KB_PLATFORM_ROOT: platformRoot,
      KB_JOURNEY_MCP_RUNTIME_TOKEN: token,
    }
    for (const key of ['KB_NET_OFFSET', 'KB_SOCKET_PATH', 'KB_SOCKET_HASH', 'KB_PROJECT_ID']) {
      delete env[key]
    }
    child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--serve', projectRoot, kbHome,
      launcherPath, String(process.pid), platformRoot], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })))
    const ready = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('project runtime did not become ready in 120 seconds')), 120000)
      child.stdout.on('data', chunk => {
        stdout += chunk.toString()
        const match = stdout.match(/(?:^|\n)KB_MCP_READY:(\d+)\r?\n/)
        if (match) { clearTimeout(timeout); resolve(Number(match[1])) }
      })
      child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000) })
      child.once('error', error => { clearTimeout(timeout); reject(error) })
      closed.then(({ code, signal }) => {
        clearTimeout(timeout)
        reject(new Error(`project runtime exited before readiness (${code ?? signal}): ${stderr || stdout.slice(-2000)}`))
      })
    })
    return await probe(await ready, token)
  } finally {
    if (child && closed) {
      child.kill('SIGTERM')
      const force = setTimeout(() => child.kill('SIGKILL'), 10000)
      force.unref()
      await closed
      clearTimeout(force)
    }
    await rm(rootDir, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--serve') {
  const [, , , projectRoot, kbHome, launcherPath, parentPid] = process.argv
  const token = process.env.KB_JOURNEY_MCP_RUNTIME_TOKEN
  if (!token) throw new Error('Missing Journey MCP runtime token')
  await serve(projectRoot, kbHome, launcherPath, Number(parentPid), token)
} else {
  try {
    console.log(JSON.stringify(await runProbe()))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
