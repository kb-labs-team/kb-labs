import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { defineConfig, devices } from '@playwright/test'

const repoRoot = path.resolve(__dirname, '../..')

function detectInstalledChromiumExecutable(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  }
  const cacheDir = path.join(os.homedir(), 'Library/Caches/ms-playwright')
  if (!fs.existsSync(cacheDir)) return undefined
  const entries = fs
    .readdirSync(cacheDir)
    .filter((name) => name.startsWith('chromium_headless_shell-'))
    .sort()
    .reverse()
  for (const name of entries) {
    const candidate = path.join(
      cacheDir,
      name,
      'chrome-headless-shell-mac-arm64',
      'chrome-headless-shell',
    )
    if (fs.existsSync(candidate)) return candidate
  }
  return undefined
}

const executablePath = detectInstalledChromiumExecutable()

const gwHttpsPort = process.env.ADR0062_GW_HTTPS_PORT ?? '4443'
const proxyHttpsPort = process.env.ADR0062_PROXY_HTTPS_PORT ?? '4444'
const localHttpsPort = process.env.ADR0062_LOCAL_HTTPS_PORT ?? '4445'
const idpHttpsPort = process.env.ADR0062_IDP_HTTPS_PORT ?? '9443'

const HOST_RESOLVER_RULES = [
  `MAP acme.kblabs.test:443 127.0.0.1:${gwHttpsPort}`,
  `MAP acme.kblabs.test:8443 127.0.0.1:${proxyHttpsPort}`,
  `MAP other.kblabs.test:443 127.0.0.1:${gwHttpsPort}`,
  `MAP local.kblabs.test:443 127.0.0.1:${localHttpsPort}`,
  `MAP idp.example.test:443 127.0.0.1:${idpHttpsPort}`,
].join(',')

export default defineConfig({
  testDir: repoRoot,
  testMatch: [
    'e2e/auth/specs/11-adr0062-auth-adapters-and-rbac.spec.ts',
    'e2e/auth/specs-oauth/09-saml-form-post-and-linking.spec.ts',
    'e2e/studio/scenarios/default/cases/live-auth-adapters-and-rbac.spec.ts',
  ],
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: process.env.ADR0062_GATEWAY_URL ?? 'https://acme.kblabs.test',
    actionTimeout: 10_000,
    ignoreHTTPSErrors: true,
    storageState: undefined,
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: {
          ...(executablePath ? { executablePath } : {}),
          args: [`--host-resolver-rules=${HOST_RESOLVER_RULES}`],
        },
      },
    },
  ],
})
