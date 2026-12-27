import http from 'node:http'
import crypto from 'node:crypto'
import type { AddressInfo } from 'node:net'

export interface StrictOAuthMcpLoopbackOptions {
  /** MCP serverInfo.name returned by JSON-RPC `initialize`. */
  serverName?: string
  /** Tool name exposed by JSON-RPC `tools/list`. */
  toolName?: string
  /** Text returned by JSON-RPC `tools/call`. */
  toolResponseText?: string
  /** Prefix for dynamically registered client IDs. */
  clientIdPrefix?: string
}

export interface StrictOAuthMcpLoopbackServer {
  baseUrl: string
  mockBearer: string
  wasDcrCalled: () => boolean
  getLastClientId: () => string
  close: () => Promise<void>
}

export interface FailingOAuthLoopbackOptions {
  status?: number
  error?: string
  errorDescription?: string
}

export interface FailingOAuthLoopbackServer {
  baseUrl: string
  requestCount: () => number
  close: () => Promise<void>
}

interface IssuedCode {
  codeChallenge: string
  clientId: string
  redirectUri: string
}

/**
 * Start a real loopback OAuth 2.1 + Streamable HTTP MCP test server that
 * enforces strict protocol rules instead of blindly returning 200 OK:
 * - Persists DCR clients from `POST /register` (requiring valid `redirect_uris`)
 * - Rejects non-HTTPS CIMD `client_id` URLs and unregistered `client_id`s with `400 invalid_client`
 * - Requires exact registered `redirect_uri`, `state`, `code_challenge`, and `code_challenge_method=S256`
 * - Requires `grant_type=authorization_code`, matching `client_id`, matching `redirect_uri`,
 *   one-time `code`, and SHA-256 `base64url` PKCE `code_verifier` on `POST /token`
 * - Requires `Authorization: Bearer <mockBearer>` on `POST /mcp`
 */
export async function startStrictOAuthMcpLoopbackServer(
  options: StrictOAuthMcpLoopbackOptions = {},
): Promise<StrictOAuthMcpLoopbackServer> {
  const serverName = options.serverName ?? 'mock-e2e'
  const toolName = options.toolName ?? 'e2e_ping'
  const toolResponseText = options.toolResponseText ?? 'e2e-pong'
  const clientIdPrefix = options.clientIdPrefix ?? 'dcr_e2e_client_'

  const registeredClients = new Map<string, string[]>()
  const issuedCodes = new Map<string, IssuedCode>()
  const mockBearer = ['mock', 'oauth', 'e2e', crypto.randomBytes(4).toString('hex')].join('_')
  let baseUrl = ''
  let dcrCalled = false
  let lastClientId = ''

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', baseUrl || 'http://127.0.0.1')
    if (u.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          registration_endpoint: `${baseUrl}/register`,
          revocation_endpoint: `${baseUrl}/revoke`,
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: ['S256'],
        }),
      )
      return
    }
    if (u.pathname === '/register' && req.method === 'POST') {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        let body: { redirect_uris?: unknown }
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { redirect_uris?: unknown }
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_client_metadata', error_description: 'Invalid JSON body' }))
          return
        }
        const redirectUris = Array.isArray(body.redirect_uris)
          ? body.redirect_uris.filter((v): v is string => typeof v === 'string' && /^https?:\/\//i.test(v))
          : []
        if (redirectUris.length === 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must be a non-empty array of HTTP(S) URLs' }))
          return
        }
        dcrCalled = true
        const clientId = `${clientIdPrefix}${crypto.randomBytes(4).toString('hex')}`
        registeredClients.set(clientId, redirectUris)
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ client_id: clientId, redirect_uris: redirectUris }))
      })
      return
    }
    if (u.pathname === '/authorize' && req.method === 'GET') {
      const redirectUri = u.searchParams.get('redirect_uri')
      const state = u.searchParams.get('state')
      const codeChallenge = u.searchParams.get('code_challenge')
      const codeChallengeMethod = u.searchParams.get('code_challenge_method')
      const clientId = u.searchParams.get('client_id') ?? ''
      lastClientId = clientId
      // Mirror real providers (Linear/Figma/Notion): reject non-HTTPS client_id metadata URLs.
      if (clientId.startsWith('http://')) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_client', error_description: 'HTTPS CIMD URL required' }))
        return
      }
      const allowedRedirects = registeredClients.get(clientId)
      if (!allowedRedirects) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_client', error_description: 'Unregistered client_id' }))
        return
      }
      if (!redirectUri || !allowedRedirects.includes(redirectUri)) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_request', error_description: 'redirect_uri mismatch' }))
        return
      }
      if (!state || !codeChallenge || codeChallengeMethod !== 'S256') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_request', error_description: 'state, code_challenge, and code_challenge_method=S256 are required' }))
        return
      }
      const code = `code_${crypto.randomBytes(6).toString('hex')}`
      issuedCodes.set(code, { codeChallenge, clientId, redirectUri })
      const dest = new URL(redirectUri)
      dest.searchParams.set('code', code)
      dest.searchParams.set('state', state)
      dest.searchParams.set('iss', baseUrl)
      res.writeHead(302, { Location: dest.href })
      res.end()
      return
    }
    if (u.pathname === '/token' && req.method === 'POST') {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
        const grantType = form.get('grant_type')
        if (grantType !== 'authorization_code') {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'unsupported_grant_type' }))
          return
        }
        const code = form.get('code') ?? ''
        const issued = issuedCodes.get(code)
        const clientId = form.get('client_id') ?? ''
        const redirectUri = form.get('redirect_uri') ?? ''
        const verifier = form.get('code_verifier') ?? ''
        const computed = crypto.createHash('sha256').update(verifier).digest('base64url')
        if (
          !issued
          || issued.clientId !== clientId
          || issued.redirectUri !== redirectUri
          || computed !== issued.codeChallenge
        ) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        issuedCodes.delete(code)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            access_token: mockBearer,
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'read',
          }),
        )
      })
      return
    }
    if (u.pathname === '/revoke' && req.method === 'POST') {
      res.writeHead(200).end()
      return
    }
    if (u.pathname === '/mcp' && req.method === 'POST') {
      if (req.headers.authorization !== `Bearer ${mockBearer}`) {
        res.writeHead(401).end()
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method: string }
        if (rpc.id === undefined) {
          res.writeHead(202).end()
          return
        }
        if (rpc.method === 'initialize') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: serverName, version: '1.0' } },
            }),
          )
          return
        }
        if (rpc.method === 'tools/list') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                tools: [{ name: toolName, description: 'Ping from strict mock OAuth MCP', inputSchema: { type: 'object' } }],
              },
            }),
          )
          return
        }
        if (rpc.method === 'tools/call') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: toolResponseText }] },
            }),
          )
          return
        }
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: `Method not found: ${rpc.method}` } }))
      })
      return
    }
    res.writeHead(404).end()
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  return {
    baseUrl,
    mockBearer,
    wasDcrCalled: () => dcrCalled,
    getLastClientId: () => lastClientId,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

/**
 * Start a real loopback HTTP server that always returns an OAuth error status
 * (default `503 temporarily_unavailable`) so E2E specs can test dead-click
 * failure UX without `page.route()` mocks.
 */
export async function startFailingOAuthLoopbackServer(
  options: FailingOAuthLoopbackOptions = {},
): Promise<FailingOAuthLoopbackServer> {
  const status = options.status ?? 503
  const error = options.error ?? 'temporarily_unavailable'
  const errorDescription = options.errorDescription ?? 'Provider offline'
  let count = 0

  const server = http.createServer((_req, res) => {
    count++
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error, error_description: errorDescription }))
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  return {
    baseUrl,
    requestCount: () => count,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}
