import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  startFailingOAuthLoopbackServer,
  startStrictOAuthMcpLoopbackServer,
} from '../src/strict-oauth-loopback.ts'

test('strict OAuth loopback server rejects http:// CIMD, unregistered clients, bad redirect_uri, and missing/plain PKCE', async () => {
  const server = await startStrictOAuthMcpLoopbackServer({ toolName: 'ping_check' })
  try {
    const httpCimd = await fetch(
      `${server.baseUrl}/authorize?client_id=${encodeURIComponent('http://127.0.0.1/client.json')}&redirect_uri=${encodeURIComponent('http://127.0.0.1/cb')}&state=s1&code_challenge=abc&code_challenge_method=S256`,
    )
    assert.equal(httpCimd.status, 400)
    assert.equal((await httpCimd.json()).error, 'invalid_client')

    const unregistered = await fetch(
      `${server.baseUrl}/authorize?client_id=unknown_client&redirect_uri=${encodeURIComponent('http://127.0.0.1/cb')}&state=s1&code_challenge=abc&code_challenge_method=S256`,
    )
    assert.equal(unregistered.status, 400)
    assert.equal((await unregistered.json()).error, 'invalid_client')

    const badReg = await fetch(`${server.baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'no-redirects' }),
    })
    assert.equal(badReg.status, 400)
    assert.equal((await badReg.json()).error, 'invalid_redirect_uri')

    const callbackUri = 'http://127.0.0.1:4999/cb'
    const reg = await fetch(`${server.baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'kb-e2e', redirect_uris: [callbackUri] }),
    })
    const { client_id: clientId } = await reg.json()

    const badRedirect = await fetch(
      `${server.baseUrl}/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/evil')}&state=s1&code_challenge=abc&code_challenge_method=S256`,
    )
    assert.equal(badRedirect.status, 400)
    assert.equal((await badRedirect.json()).error, 'invalid_request')

    const missingMethod = await fetch(
      `${server.baseUrl}/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(callbackUri)}&state=s1&code_challenge=abc`,
    )
    assert.equal(missingMethod.status, 400)
    assert.equal((await missingMethod.json()).error, 'invalid_request')

    const plainMethod = await fetch(
      `${server.baseUrl}/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(callbackUri)}&state=s1&code_challenge=abc&code_challenge_method=plain`,
    )
    assert.equal(plainMethod.status, 400)
    assert.equal((await plainMethod.json()).error, 'invalid_request')
  } finally {
    await server.close()
  }
})

test('strict OAuth loopback server enforces DCR, PKCE S256, grant_type, binding, one-time code, and MCP bearer auth', async () => {
  const server = await startStrictOAuthMcpLoopbackServer({ toolName: 'ping_check' })
  try {
    const callbackUri = 'http://127.0.0.1:4999/cb'
    assert.equal(server.wasDcrCalled(), false)
    const reg = await fetch(`${server.baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'kb-e2e', redirect_uris: [callbackUri] }),
    })
    assert.equal(reg.status, 201)
    const { client_id: clientId } = await reg.json()
    assert.match(clientId, /^dcr_e2e_client_/)
    assert.equal(server.wasDcrCalled(), true)

    const verifier = crypto.randomBytes(32).toString('base64url')
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
    const authRes = await fetch(
      `${server.baseUrl}/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(callbackUri)}&state=st1&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`,
      { redirect: 'manual' },
    )
    assert.equal(authRes.status, 302)
    assert.equal(server.getLastClientId(), clientId)
    const location = new URL(authRes.headers.get('location'))
    const code = location.searchParams.get('code')
    assert.ok(code)
    assert.equal(location.searchParams.get('state'), 'st1')

    // Wrong grant_type rejected.
    const badGrant = await fetch(`${server.baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', code, client_id: clientId, redirect_uri: callbackUri, code_verifier: verifier }),
    })
    assert.equal(badGrant.status, 400)
    assert.equal((await badGrant.json()).error, 'unsupported_grant_type')

    // Wrong client_id or redirect_uri rejected without consuming the valid code.
    const badClient = await fetch(`${server.baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: 'other', redirect_uri: callbackUri, code_verifier: verifier }),
    })
    assert.equal(badClient.status, 400)
    assert.equal((await badClient.json()).error, 'invalid_grant')

    // Wrong verifier rejected without consuming the valid code.
    const badToken = await fetch(`${server.baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: callbackUri, code_verifier: 'wrong-verifier' }),
    })
    assert.equal(badToken.status, 400)
    assert.equal((await badToken.json()).error, 'invalid_grant')

    // Valid exchange succeeds once, replay fails.
    const okToken = await fetch(`${server.baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: callbackUri, code_verifier: verifier }),
    })
    assert.equal(okToken.status, 200)
    assert.equal((await okToken.json()).access_token, server.mockBearer)

    const replayToken = await fetch(`${server.baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: callbackUri, code_verifier: verifier }),
    })
    assert.equal(replayToken.status, 400)

    // MCP endpoint enforces Bearer token and rejects unknown JSON-RPC methods.
    const unauthMcp = await fetch(`${server.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    assert.equal(unauthMcp.status, 401)

    const okMcp = await fetch(`${server.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.mockBearer}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    assert.equal(okMcp.status, 200)
    assert.equal((await okMcp.json()).result.tools[0].name, 'ping_check')

    const unknownMcp = await fetch(`${server.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.mockBearer}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'unknown/method' }),
    })
    assert.equal(unknownMcp.status, 400)
    assert.equal((await unknownMcp.json()).error.code, -32601)
  } finally {
    await server.close()
  }
})

test('failing OAuth loopback server returns configured error status and counts requests', async () => {
  const failing = await startFailingOAuthLoopbackServer({
    status: 503,
    error: 'temporarily_unavailable',
    errorDescription: 'Maintenance',
  })
  try {
    const res = await fetch(`${failing.baseUrl}/.well-known/oauth-authorization-server`)
    assert.equal(res.status, 503)
    assert.deepEqual(await res.json(), {
      error: 'temporarily_unavailable',
      error_description: 'Maintenance',
    })
    assert.equal(failing.requestCount(), 1)
  } finally {
    await failing.close()
  }
})
