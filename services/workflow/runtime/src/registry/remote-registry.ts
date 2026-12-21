import { mkdir, readFile, rm, access } from 'node:fs/promises'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { join, extname, relative, resolve, sep, isAbsolute } from 'node:path'
import { execa } from 'execa'
import fg from 'fast-glob'
import { parse as parseYaml } from 'yaml'
import { WorkflowSpecSchema, type WorkflowSpec } from '@kb-labs/workflow-contracts'
import type { ResolvedWorkflow, WorkflowRegistry } from './types'
import type { RemoteMarketplaceSource } from '../config'

const REMOTE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/
const REMOTE_REF_RE = /^[A-Za-z0-9._/-]{1,128}$/
function getGitConfigArgs(allowInsecureLocal = false): string[] {
  return [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'http.followRedirects=false',
    ...(allowInsecureLocal
      ? ['-c', 'protocol.allow=user']
      : ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always']),
    '-c', 'protocol.ext.allow=never',
    '-c', 'protocol.file.allow=never',
  ]
}

const BLOCKED_GIT_ENV_EXACT = new Set([
  'GATEWAY_INTERNAL_SECRET',
  'GATEWAY_JWT_SECRET',
  'KB_STATE_DAEMON_SECRET',
  'KB_HOST_CONTROL_TOKEN',
  'KB_REGISTRY_SIGNING_KEY',
  'KB_RUNTIME_TOKEN',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_ASKPASS',
])

function sanitizeGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    TMPDIR: process.env.TMPDIR,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  for (const [k, v] of Object.entries(env)) {
    const upper = k.toUpperCase()
    if (
      v === undefined ||
      BLOCKED_GIT_ENV_EXACT.has(upper) ||
      upper.endsWith('_INTERNAL_SECRET') ||
      upper.startsWith('KB_SECRET_')
    ) {
      delete env[k]
    }
  }
  return env
}

function expandIpv6Groups(address: string): number[] | null {
  const withoutZone = address.split('%', 1)[0] ?? ''
  if (isIP(withoutZone) !== 6) { return null }
  const halves = withoutZone.split('::')
  if (halves.length > 2) { return null }

  const parsePart = (part: string): number[] | null => {
    if (!part) { return [] }
    const segments = part.split(':')
    const out: number[] = []
    for (const seg of segments) {
      if (seg.includes('.')) {
        if (isIP(seg) !== 4) { return null }
        const [a = 0, b = 0, c = 0, d = 0] = seg.split('.').map(Number)
        out.push(((a & 0xff) << 8) | (b & 0xff), ((c & 0xff) << 8) | (d & 0xff))
      } else {
        const value = Number.parseInt(seg, 16)
        if (!Number.isFinite(value) || value < 0 || value > 0xffff) { return null }
        out.push(value)
      }
    }
    return out
  }

  const left = parsePart(halves[0] ?? '')
  if (!left) { return null }
  if (halves.length === 1) {
    return left.length === 8 ? left : null
  }
  const right = parsePart(halves[1] ?? '')
  if (!right) { return null }
  const missing = 8 - left.length - right.length
  if (missing < 0) { return null }
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function extractEmbeddedIpv4(address: string): [number, number, number, number] | null {
  const lower = address.trim().replace(/^\[|\]$/g, '').toLowerCase()
  if (isIP(lower) === 4) {
    const [a = 0, b = 0, c = 0, d = 0] = lower.split('.').map(Number)
    return [a, b, c, d]
  }
  const groups = expandIpv6Groups(lower)
  if (!groups) { return null }
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups
  const toIpv4 = (): [number, number, number, number] => [
    (g6 >> 8) & 0xff,
    g6 & 0xff,
    (g7 >> 8) & 0xff,
    g7 & 0xff,
  ]
  // IPv4-mapped (::ffff:w.x.y.z)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return toIpv4()
  }
  // IPv4-translated (::ffff:0:w.x.y.z)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return toIpv4()
  }
  // IPv4-compatible (::w.x.y.z), excluding :: and ::1
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && !(g6 === 0 && (g7 === 0 || g7 === 1))) {
    return toIpv4()
  }
  // NAT64 well-known prefix (64:ff9b::w.x.y.z)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return toIpv4()
  }
  return null
}

function isBlockedIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) { return true }
  if (a === 100 && b >= 64 && b <= 127) { return true }
  if (a === 169 && b === 254) { return true }
  if (a === 172 && b >= 16 && b <= 31) { return true }
  if (a === 192 && b === 168) { return true }
  return false
}

function isBlockedIpAddress(address: string): boolean {
  const lower = address.trim().replace(/^\[|\]$/g, '').toLowerCase()
  const embeddedV4 = extractEmbeddedIpv4(lower)
  if (embeddedV4 !== null) {
    return isBlockedIpv4(embeddedV4)
  }
  if (isIP(lower) === 6) {
    if (lower === '::' || lower === '::1') { return true }
    if (lower.startsWith('64:ff9b:')) { return true }
    const groups = expandIpv6Groups(lower)
    if (!groups) { return true }
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
      return true
    }
    if (g0 === 0x0064 && g1 === 0xff9b) { return true }
    const expandedFirst = `${g0.toString(16).padStart(4, '0')}:`
    if (/^fe[89ab][0-9a-f]:/.test(expandedFirst)) { return true }
    if ((g0 & 0xfe00) === 0xfc00) { return true }
    if ((g0 & 0xff00) === 0xff00) { return true }
    return false
  }
  return false
}

export function validateRemoteName(name: string): void {
  if (!REMOTE_NAME_RE.test(name) || name === '.' || name === '..') {
    throw new Error(`Invalid remote name: "${name}"`)
  }
}

export function validateRemoteRef(ref: string): void {
  if (!REMOTE_REF_RE.test(ref) || ref.startsWith('-') || ref.includes('..') || ref.startsWith('/') || ref.endsWith('/')) {
    throw new Error(`Invalid remote ref: "${ref}"`)
  }
}

export async function validateRemoteUrl(
  rawUrl: string,
  allowInsecureLocal = false,
): Promise<void> {
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.startsWith('-') || /[\u0000-\u0020\u007f]/.test(trimmed)) {
    throw new Error(`Invalid remote URL: "${rawUrl}"`)
  }
  if (/^ext::/i.test(trimmed)) {
    throw new Error(`Disallowed remote URL protocol: "${rawUrl}"`)
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid remote URL: "${rawUrl}"`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Remote URL must not embed credentials: "${rawUrl}"`)
  }
  const protocol = parsed.protocol.toLowerCase()
  if (protocol === 'file:' || protocol === 'ssh:' || protocol === 'git:' || protocol === 'git+ssh:') {
    throw new Error(`Disallowed remote URL protocol "${protocol}": "${rawUrl}"`)
  }
  if (protocol !== 'https:') {
    if (!(allowInsecureLocal && protocol === 'http:')) {
      throw new Error(`Remote URL must use https:// (got "${protocol}")`)
    }
  }
  if (allowInsecureLocal) {
    return
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === 'metadata.google.internal') {
    throw new Error(`Disallowed remote host "${hostname}"`)
  }
  if (isIP(hostname) !== 0) {
    if (isBlockedIpAddress(hostname)) {
      throw new Error(`Disallowed private/loopback remote IP "${hostname}"`)
    }
    return
  }
  const addresses = await lookup(hostname, { all: true })
  if (addresses.length === 0) {
    throw new Error(`Could not resolve remote host "${hostname}"`)
  }
  for (const entry of addresses) {
    if (isBlockedIpAddress(entry.address)) {
      throw new Error(`Remote host "${hostname}" resolves to disallowed IP "${entry.address}"`)
    }
  }
}
export interface LoggerLike {
  debug?(msg: string, meta?: Record<string, unknown>): void
  info?(msg: string, meta?: Record<string, unknown>): void
  warn?(msg: string, meta?: Record<string, unknown>): void
  error?(msg: string, meta?: Record<string, unknown>): void
}

export interface RemoteWorkflowRegistryConfig {
  workspaceRoot: string
  remotes: RemoteMarketplaceSource[]
  cacheDir?: string
  allowInsecureLocal?: boolean
  logger?: LoggerLike
}

/**
 * Registry for remote workflows (from git repositories)
 */
export class RemoteWorkflowRegistry implements WorkflowRegistry {
  private cache: ResolvedWorkflow[] | null = null
  private readonly cacheDir: string
  private readonly logger?: LoggerLike

  constructor(private readonly config: RemoteWorkflowRegistryConfig) {
    this.cacheDir =
      config.cacheDir ?? join(config.workspaceRoot, '.kb/workflows/remotes')
    this.logger = config.logger
  }

  async list(): Promise<ResolvedWorkflow[]> {
    if (this.cache) {
      return this.cache
    }

    // Load workflows from all remotes in parallel
    const results = await Promise.allSettled(
      this.config.remotes.map(async (remote) => {
        const remoteWorkflows = await this.loadWorkflowsFromRemote(remote)
        return { remote, workflows: remoteWorkflows }
      })
    )

    const workflows: ResolvedWorkflow[] = []
    for (const result of results) {
      if (result.status === 'fulfilled') {
        workflows.push(...result.value.workflows)
      } else {
        if (this.logger?.warn) {
          this.logger.warn('Failed to load workflows from remote', {
            error: result.reason instanceof Error ? result.reason.message : String(result.reason),
          })
        }
      }
    }

    this.cache = workflows
    return workflows
  }

  async resolve(id: string): Promise<ResolvedWorkflow | null> {
    // Remove remote: prefix if present
    const cleanId = id.startsWith('remote:') ? id.slice('remote:'.length) : id

    const all = await this.list()
    return all.find((w) => w.id === id || w.id.endsWith(':' + cleanId)) ?? null
  }

  async refresh(): Promise<void> {
    // Clear cache and update all remotes in parallel
    this.cache = null
    await Promise.all(
      this.config.remotes.map((remote) => this.updateRemote(remote))
    )
  }

  async dispose(): Promise<void> {
    // Optionally clean up cache directory
    // For now, keep it for performance
  }

  private async loadWorkflowsFromRemote(
    remote: RemoteMarketplaceSource,
  ): Promise<ResolvedWorkflow[]> {
    const workflows: ResolvedWorkflow[] = []
    const repoPath = await this.ensureRemoteCloned(remote)

    // Find workflow files in the remote
    if (remote.path) {
      if (isAbsolute(remote.path) || remote.path.split(/[\\/]/).includes('..')) {
        throw new Error(`Invalid remote path: "${remote.path}"`)
      }
    }
    const searchPath = remote.path
      ? join(repoPath, remote.path, '**/*.{yml,yaml,json}')
      : join(repoPath, '**/*.{yml,yaml,json}')

    const files = await fg([searchPath], {
      absolute: true,
      onlyFiles: true,
      ignore: ['node_modules/**', 'dist/**', '.git/**'],
    })

    // Load all workflow files in parallel
    const results = await Promise.allSettled(
      files.map(async (file) => {
        const spec = await this.loadWorkflowSpec(file)
        if (!spec) {
          return null
        }

        const relativePath = relative(repoPath, file)
        const id = this.generateId(remote.name, relativePath)

        return {
          id,
          source: 'plugin' as const, // Use 'plugin' for now, could add 'remote' later
          filePath: file,
          description: spec.description,
          // Store remote info in tags for now (metadata is limited)
          tags: [`remote:${remote.name}`],
        }
      })
    )

    for (const result of results) {
      if (result.status === 'fulfilled' && result.value !== null) {
        workflows.push(result.value)
      } else if (result.status === 'rejected' && this.logger?.warn) {
        this.logger.warn('Failed to load workflow from remote file', {
          remote: remote.name,
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        })
      }
    }

    return workflows
  }

  private resolveRepoPath(remote: RemoteMarketplaceSource): string {
    validateRemoteName(remote.name)
    const repoName = this.getRepoName(remote.url)
    const root = resolve(this.cacheDir)
    const repoPath = resolve(root, remote.name, repoName)
    if (!repoPath.startsWith(root + sep)) {
      throw new Error(`Remote repo path escapes cache directory: "${remote.name}"`)
    }
    return repoPath
  }

  private async ensureRemoteCloned(
    remote: RemoteMarketplaceSource,
  ): Promise<string> {
    validateRemoteName(remote.name)
    await validateRemoteUrl(remote.url, this.config.allowInsecureLocal)
    const ref = remote.ref ?? 'main'
    validateRemoteRef(ref)
    const repoPath = this.resolveRepoPath(remote)

    // Check if already cloned
    try {
      await access(join(repoPath, '.git'))
      // Already exists, try to update
      await this.updateRemote(remote)
      return repoPath
    } catch {
      // Not cloned yet, clone it
    }

    // Clone the repository
    await mkdir(repoPath, { recursive: true })

    try {
      await execa(
        'git',
        [...getGitConfigArgs(this.config.allowInsecureLocal), 'clone', '--depth', '1', '--branch', ref, '--end-of-options', remote.url, repoPath],
        { env: sanitizeGitEnv() },
      )
    } catch (error) {
      // Clean up on failure
      await rm(repoPath, { recursive: true, force: true }).catch(() => {})
      throw new Error(
        `Failed to clone remote ${remote.name}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }

    return repoPath
  }

  private async updateRemote(remote: RemoteMarketplaceSource): Promise<void> {
    validateRemoteName(remote.name)
    await validateRemoteUrl(remote.url, this.config.allowInsecureLocal)
    const ref = remote.ref ?? 'main'
    validateRemoteRef(ref)
    const repoPath = this.resolveRepoPath(remote)

    try {
      await access(join(repoPath, '.git'))
    } catch {
      // Not cloned yet, will be cloned on next list()
      return
    }

    try {
      // Fetch and checkout the specified ref
      await execa(
        'git',
        [...getGitConfigArgs(this.config.allowInsecureLocal), 'fetch', 'origin', '--end-of-options', ref],
        { cwd: repoPath, env: sanitizeGitEnv() },
      )
      await execa(
        'git',
        [...getGitConfigArgs(this.config.allowInsecureLocal), 'checkout', '--end-of-options', ref],
        { cwd: repoPath, env: sanitizeGitEnv() },
      )
    } catch (error) {
      if (this.logger?.warn) {
        this.logger.warn('Failed to update remote', {
          remote: remote.name,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      // Continue, use cached version
    }
  }

  private async loadWorkflowSpec(
    filePath: string,
  ): Promise<WorkflowSpec | null> {
    try {
      const raw = await readFile(filePath, 'utf8')
      const parsed = filePath.endsWith('.json') ? JSON.parse(raw) : parseYaml(raw)
      const validated = WorkflowSpecSchema.safeParse(parsed)
      if (!validated.success) {
        if (this.logger?.warn) {
          this.logger.warn('Validation failed for workflow', {
            filePath,
            errors: validated.error.issues,
          })
        }
        return null
      }
      return validated.data
    } catch (error) {
      if (this.logger?.warn) {
        this.logger.warn('Error reading or parsing workflow file', {
          filePath,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return null
    }
  }

  private generateId(remoteName: string, relativePath: string): string {
    const noExt = relativePath.replace(extname(relativePath), '')
    const cleanPath = noExt.replace(/\\/g, '/').replace(/^\//, '')
    return `remote:${remoteName}/${cleanPath}`
  }

  private getRepoName(url: string): string {
    // Extract repo name from URL
    // e.g., https://github.com/org/repo.git -> repo
    const match = url.match(/\/([^/]+?)(?:\.git)?$/)
    const candidate = match?.[1] ?? 'repo'
    if (!REMOTE_NAME_RE.test(candidate) || candidate === '.' || candidate === '..') {
      return 'repo'
    }
    return candidate
  }
}

