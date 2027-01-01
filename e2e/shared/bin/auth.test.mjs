import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import ts from 'typescript'

async function loadAuthModule(dir, gatewayUrl) {
  const authSrc = await readFile(new URL('../src/auth.ts', import.meta.url), 'utf8')
  const playwrightUrl = import.meta.resolve('@playwright/test')
  await writeFile(join(dir, 'package.json'), '{"type":"module"}')
  await writeFile(join(dir, 'urls.js'), `export const GATEWAY = ${JSON.stringify(gatewayUrl)};\n`)
  await writeFile(
    join(dir, 'auth.js'),
    ts.transpileModule(authSrc, {
      compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
    }).outputText.replace("'@playwright/test'", JSON.stringify(playwrightUrl)),
  )
  return import(pathToFileURL(join(dir, 'auth.js')).href)
}

test('loginAdmin returns cleanly in local mode when /auth/login is 404 and /health/auth reports authEnabled: false (even with ok: false)', async () => {
  let healthCalls = 0
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/auth/login') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: { code: 'KB_RUNTIME_RESOURCE_NOT_FOUND' } }))
      return
    }
    if (req.method === 'GET' && req.url === '/health/auth') {
      healthCalls++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: false,
        authEnabled: false,
        issues: [{ code: 'jwt_secret_default', severity: 'error' }],
      }))
      return
    }
    res.writeHead(500)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const prevSecuredMode = process.env.KB_SECURED_MODE
  delete process.env.KB_SECURED_MODE
  const dir = await mkdtemp(join(tmpdir(), 'kb-e2e-auth-test-'))

  try {
    const { loginAdmin } = await loadAuthModule(dir, `http://127.0.0.1:${address.port}`)
    const request = {
      post: async (url, init) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(init?.data ?? {}),
        })
        return { ok: () => res.ok, status: () => res.status, text: () => res.text(), json: () => res.json() }
      },
      get: async (url) => {
        const res = await fetch(url)
        return { ok: () => res.ok, status: () => res.status, text: () => res.text(), json: () => res.json() }
      },
    }
    await loginAdmin(request)
    assert.equal(healthCalls, 1)
  } finally {
    if (prevSecuredMode === undefined) delete process.env.KB_SECURED_MODE
    else process.env.KB_SECURED_MODE = prevSecuredMode
    await rm(dir, { recursive: true, force: true })
    server.close()
  }
})
