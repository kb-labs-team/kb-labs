import { test, expect, type APIRequestContext } from '@playwright/test'
import { GATEWAY } from '@kb-labs/e2e-shared/urls.js'
import {
  registerAgent,
  issueToken,
  getAdminAccessToken,
  createHostEnrollmentToken,
  unwrapGatewaySuccess,
} from '@kb-labs/e2e-shared/auth.js'

async function registerHostWithEnrollment(
  request: APIRequestContext,
  name: string,
): Promise<{ hostId: string; machineToken: string; adminToken: string; namespaceId: string }> {
  const adminToken = await getAdminAccessToken(request)
  const enrollment = await createHostEnrollmentToken(request, { adminToken })

  const regRes = await request.post(`${GATEWAY}/hosts/register`, {
    headers: { Authorization: `Bearer ${enrollment.token}` },
    data: { name, namespaceId: enrollment.namespaceId, capabilities: [], workspacePaths: [] },
  })
  expect(regRes.status()).toBe(201)
  const { hostId, machineToken } = unwrapGatewaySuccess<{ hostId: string; machineToken: string }>(await regRes.json())
  expect(hostId).toBeTruthy()
  expect(machineToken).toBeTruthy()
  return { hostId, machineToken, adminToken, namespaceId: enrollment.namespaceId }
}

test('GW-H-01: POST /hosts/register returns hostId and machineToken', async ({ request }) => {
  // Hardened contract (S-383.1): unauthenticated remote registration is rejected.
  const unauthRes = await request.post(`${GATEWAY}/hosts/register`, {
    data: { name: 'e2e-host-unauth', namespaceId: 'e2e-unauth', capabilities: [], workspacePaths: [] },
  })
  expect(unauthRes.status()).toBe(401)

  const enrollment = await createHostEnrollmentToken(request)
  expect(enrollment.token).toMatch(/^kbl_enroll_/)

  const res = await request.post(`${GATEWAY}/hosts/register`, {
    headers: { Authorization: `Bearer ${enrollment.token}` },
    data: { name: 'e2e-host-reg', namespaceId: enrollment.namespaceId, capabilities: [], workspacePaths: [] },
  })
  expect(res.status()).toBe(201)
  const { hostId, machineToken } = unwrapGatewaySuccess<{ hostId: string; machineToken: string }>(await res.json())
  expect(hostId).toBeTruthy()
  expect(machineToken).toMatch(/^kbl_host_/)

  // Single-use enrollment token cannot be reused.
  const reuseRes = await request.post(`${GATEWAY}/hosts/register`, {
    headers: { Authorization: `Bearer ${enrollment.token}` },
    data: { name: 'e2e-host-reg-reuse', namespaceId: enrollment.namespaceId, capabilities: [], workspacePaths: [] },
  })
  expect(reuseRes.status()).toBe(401)
})

test('GW-H-02: GET /hosts with token returns array', async ({ request }) => {
  const creds = await registerAgent(request)
  const tokens = await issueToken(request, creds)
  const res = await request.get(`${GATEWAY}/hosts`, {
    headers: { Authorization: `Bearer ${tokens.accessToken}` },
  })
  expect(res.status()).toBe(200)
  const { hosts } = unwrapGatewaySuccess<{ hosts: unknown[] }>(await res.json())
  expect(Array.isArray(hosts)).toBe(true)
})

test('GW-H-03: GET /hosts/:hostId returns registered host detail', async ({ request }) => {
  const { hostId, adminToken } = await registerHostWithEnrollment(request, 'e2e-host-get')

  const res = await request.get(`${GATEWAY}/hosts/${encodeURIComponent(hostId)}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })
  expect(res.status()).toBe(200)
  const host = unwrapGatewaySuccess<{ hostId: string }>(await res.json())
  expect(host.hostId).toBe(hostId)
})

test('GW-H-04: DELETE /hosts/:hostId removes the host', async ({ request }) => {
  const { hostId, adminToken } = await registerHostWithEnrollment(request, 'e2e-host-del')

  const delRes = await request.delete(`${GATEWAY}/hosts/${encodeURIComponent(hostId)}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })
  expect(delRes.status()).toBe(204)

  const getRes = await request.get(`${GATEWAY}/hosts/${encodeURIComponent(hostId)}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })
  expect(getRes.status()).toBe(404)
})

test('GW-H-05: GET /hosts without token returns 401', async ({ request }) => {
  const res = await request.get(`${GATEWAY}/hosts`)
  expect([401, 403]).toContain(res.status())
})
