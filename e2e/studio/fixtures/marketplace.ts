import type { Page, Route } from '@playwright/test'

export const projectA = { id: 'project-a', name: 'Project A' }
export const projectB = { id: 'project-b', name: 'Project B' }
export const platformProject = { id: 'platform-root', name: 'Platform checkout' }
export const commit = { id: '@kb-labs/commit', version: '2.120.1', source: 'marketplace', primaryKind: 'plugin', provides: ['plugin'], enabled: true, scope: 'project' }
export const adapter = { id: '@kb-labs/adapters-vibeproxy', version: '2.3.4', source: 'registry', primaryKind: 'adapter', provides: ['adapter'], enabled: true, scope: 'platform' }
const manifest = {
  pluginId: commit.id, source: 'npm', pluginRoot: '/marketplace/commit',
  manifest: { schema: 'kb.plugin/3', id: commit.id, version: '0.1.0',
    display: { name: 'Commit Generator', description: 'Generate commit messages' },
    permissions: { fs: { mode: 'read', allow: ['.kb/**'] } } },
}
const packages = [
  { handle: 'kb-labs', name: 'commit', fullName: 'kb-labs/commit', identity: commit.id, version: '1.2.3', primaryKind: 'plugin', description: 'Commit plugin', featured: false, badges: [], trust: 'trusted', installs: 0 },
  { handle: 'kb-labs', name: 'adapters-vibeproxy', fullName: 'kb-labs/adapters-vibeproxy', identity: adapter.id, version: adapter.version, primaryKind: 'adapter', description: 'VibeProxy adapter', featured: false, badges: [], trust: 'trusted', installs: 0 },
]

export async function marketplaceFixture(page: Page) {
  const state = {
    installed: new Map<string, typeof commit>(), requests: [] as Array<{ path: string; body: Record<string, unknown> }>,
    failPlugins: false, failAdapters: false, failGateway: false, trusted: true, failInstall: false, adapterInstalled: true,
    installGate: undefined as Promise<void> | undefined,
    activity: new Map<string, { recordType: string; id: string; schemaVersion: number; source: string; owner: string; rootId: string; title: string; status: string; startedAt: string; updatedAt: string; version: number; references: never[]; supportedActions: never[] }>(),
  }
  async function respond(route: Route, data: unknown, status = 200) {
    await route.fulfill({ status, json: status >= 400 ? data : { ok: true, data } })
  }
  await page.addInitScript(id => {
    if (!sessionStorage.getItem('marketplace-fixture-initialized')) {
      localStorage.setItem('kb-studio-active-project', id)
      sessionStorage.setItem('marketplace-fixture-initialized', '1')
    }
  }, projectA.id)
  await page.route('**/*', async route => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(route.request().method())) return route.abort()
    return route.continue()
  })
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    const body = request.method() === 'GET' ? {} : (request.postDataJSON() ?? {}) as Record<string, unknown>
    if (request.method() !== 'GET') state.requests.push({ path, body })
    if (path === '/api/auth/me') return respond(route, { userId: 'local-admin', email: 'local-admin', tenantId: 'local', namespaceId: 'local' })
    if (path === '/api/auth/permissions') return respond(route, { permissions: ['platform-settings:read', 'platform-settings:write', 'plugins:read', 'plugins:write', 'activity:read', 'activity:publish', 'activity:update'] })
    const activityProject = path.match(/^\/api\/v1\/projects\/([^/]+)\/rest\/activity\/activity\.(snapshot|changes|read|notifications)$/)
    if (activityProject) {
      const item = state.activity.get(decodeURIComponent(activityProject[1]!))
      if (activityProject[2] === 'snapshot') return respond(route, { records: item ? [item] : [], cursor: 'fixture' })
      if (activityProject[2] === 'changes') return respond(route, { transitions: [], cursor: 'fixture', more: false })
      if (activityProject[2] === 'read') return respond(route, { record: item, actions: [] })
      return respond(route, { records: [] })
    }
    const registryProject = path.match(/^\/api\/v1\/projects\/([^/]+)\/rest\/studio\/registry$/)
    if (registryProject) {
      const entry = state.installed.get(decodeURIComponent(registryProject[1]!))
      return respond(route, {
        schema: 'kb.studio/2', schemaVersion: 2, generatedAt: new Date().toISOString(),
        plugins: entry?.enabled ? [{ pluginId: commit.id, remoteName: 'commit', remoteEntryUrl: '/plugins/commit/remoteEntry.js',
          pages: [{ id: 'commit.home', title: 'Commit', route: '/p/commit', entry: './Commit' }], menus: [] }] : [],
      })
    }
    if (path === '/api/v1/projects') return respond(route, [projectA, projectB, platformProject])
    if (path === '/api/v1/plugins/registry') {
      if (state.failGateway) return respond(route, { ok: false, error: { code: 'UNAVAILABLE', message: 'Gateway unavailable', hint: 'Retry' } }, 503)
      return respond(route, { manifests: [manifest], apiBasePath: '/api/v1' })
    }
    if (path === '/api/v1/plugins' && request.method() === 'GET') {
      if (state.failPlugins) return respond(route, { error: 'Unavailable' }, 503)
      if (url.searchParams.get('projectId') === platformProject.id) return respond(route, [{ ...commit, scope: 'platform' }])
      const entry = state.installed.get(url.searchParams.get('projectId') ?? '')
      return respond(route, entry ? [entry] : [])
    }
    if (path === '/api/v1/marketplace/packages' && request.method() === 'GET') {
      if (state.failAdapters) return respond(route, { error: 'Unavailable' }, 503)
      return respond(route, { entries: state.adapterInstalled ? [adapter] : [], total: state.adapterInstalled ? 1 : 0 })
    }
    if (path.endsWith('/marketplace/registry/catalog/status')) return respond(route, { trustedInstallAvailable: state.trusted })
    if (path.endsWith('/marketplace/registry/catalog/packages')) {
      const q = (url.searchParams.get('q') ?? '').toLowerCase()
      return respond(route, packages.filter(pkg => !q || [pkg.identity, pkg.name, pkg.fullName].some(value => value.toLowerCase().includes(q))))
    }
    const pkg = packages.find(item => path.endsWith('/marketplace/registry/catalog/packages/' + item.handle + '/' + item.name))
    if (pkg) return respond(route, { name: pkg.name, authorHandle: pkg.handle, primaryKind: pkg.primaryKind, meta: { name: pkg.name, identity: pkg.identity, version: pkg.version, description: pkg.description, permissions: ['filesystem:read'] }, versions: [{ version: pkg.version, publishedAt: '2026-11-24T00:00:00Z', integrity: 'sha512-test' }] })
    if (path.endsWith('/plugins/install') || path.endsWith('/plugins/install-from-registry')) {
      const projectId = String(body.projectId)
      const now = new Date().toISOString()
      const activity = { recordType: 'activity', id: 'install-1', schemaVersion: 1, source: 'marketplace', owner: 'host', rootId: 'install-1', title: 'Install ' + String(body.spec), status: 'running', startedAt: now, updatedAt: now, version: 1, references: [] as never[], supportedActions: [] as never[] }
      state.activity.set(projectId, activity)
      await state.installGate
      if (state.failInstall || String(body.spec).includes('unknown-package')) {
        activity.status = 'failed'
        return respond(route, { ok: false, error: { code: 'KB_PLUGIN_NOT_FOUND', area: 'plugin', stage: 'run', severity: 'error', retryable: false, message: 'Package not found', hint: 'Check the package name', details: { plugin: String(body.spec) } } }, 404)
      }
      activity.status = 'completed'
      state.installed.set(String(body.projectId), { ...commit })
      return respond(route, { installed: [{ id: commit.id, version: commit.version }] }, 201)
    }
    if (path.endsWith('/plugins/enable') || path.endsWith('/plugins/disable')) {
      const entry = state.installed.get(String(body.projectId))
      if (entry) entry.enabled = path.endsWith('/enable')
      return respond(route, { id: commit.id, enabled: path.endsWith('/enable') })
    }
    if (path.endsWith('/plugins/uninstall')) {
      state.installed.delete(String(body.projectId))
      return respond(route, { id: commit.id, removed: true })
    }
    if (path.endsWith('/marketplace/packages/adapters/install')) {
      state.adapterInstalled = true
      return respond(route, { installed: [{ id: adapter.id, version: adapter.version }] }, 201)
    }
    return respond(route, {})
  })
  return state
}
