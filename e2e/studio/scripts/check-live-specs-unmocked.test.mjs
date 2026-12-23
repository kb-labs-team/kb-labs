import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const scenariosRoot = resolve(scriptDir, '..', 'scenarios')

function stripComments(source) {
  let out = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch
      out += ch
      i++
      while (i < source.length) {
        if (source[i] === '\\' && i + 1 < source.length) {
          out += source[i] + source[i + 1]
          i += 2
          continue
        }
        out += source[i]
        if (source[i] === quote) {
          i++
          break
        }
        i++
      }
      continue
    }
    out += ch
    i++
  }
  return out
}

function extractCalls(source, pattern) {
  const calls = []
  const re = new RegExp(pattern, 'g')
  let match
  while ((match = re.exec(source)) !== null) {
    const start = match.index
    let depth = 0
    let i = match.index + match[0].length - 1
    while (i < source.length) {
      const ch = source[i]
      if (ch === '\'' || ch === '"' || ch === '`') {
        const quote = ch
        i++
        while (i < source.length) {
          if (source[i] === '\\' && i + 1 < source.length) {
            i += 2
            continue
          }
          if (source[i] === quote) break
          i++
        }
      } else if (ch === '(') {
        depth++
      } else if (ch === ')') {
        depth--
        if (depth === 0) {
          calls.push({ start, text: source.slice(start, i + 1) })
          break
        }
      }
      i++
    }
  }
  return calls
}

function findLineNumber(source, index) {
  let line = 1
  for (let i = 0; i < index; i++) {
    if (source[i] === '\n') line++
  }
  return line
}

const FORBIDDEN_ROUTE_PATTERNS = [
  { rule: 'no-page-route', regex: /\bpage\.route\s*\(/g, label: 'page.route(' },
  { rule: 'no-context-route', regex: /\bcontext\.route\s*\(/g, label: 'context.route(' },
  { rule: 'no-page-route-ws', regex: /\bpage\.routeWebSocket\s*\(/g, label: 'page.routeWebSocket(' },
  { rule: 'no-context-route-ws', regex: /\bcontext\.routeWebSocket\s*\(/g, label: 'context.routeWebSocket(' },
]

const MISSING_PLUGIN_SKIP_PATTERN =
  /(?:!\s*(?:plugins?|hasAgents?|hasPlugin|has[A-Z]\w*Plugin|installedPlugins?|agents?Installed|agents?)\b|(?:plugin|agents?)\s+(?:is\s+)?(?:not\s+installed|missing)|not\s+installed)/i

export function findLiveSpecViolations(source, filePath) {
  const code = stripComments(source)
  const violations = []

  for (const { rule, regex, label } of FORBIDDEN_ROUTE_PATTERNS) {
    regex.lastIndex = 0
    let match
    while ((match = regex.exec(code)) !== null) {
      violations.push({
        filePath,
        line: findLineNumber(code, match.index),
        rule,
        message: `Live spec must not call ${label}`,
      })
    }
  }

  for (const call of extractCalls(code, '\\btest\\.skip\\s*\\(')) {
    if (MISSING_PLUGIN_SKIP_PATTERN.test(call.text)) {
      violations.push({
        filePath,
        line: findLineNumber(code, call.start),
        rule: 'no-missing-plugin-skip',
        message: `Live spec must assert required plugins instead of skipping: ${call.text}`,
      })
    }
  }

  return violations
}

function collectLiveSpecs(dir) {
  const results = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectLiveSpecs(fullPath))
    } else if (entry.isFile() && /^live-.*\.spec\.ts$/.test(entry.name)) {
      results.push(fullPath)
    }
  }
  return results.sort()
}

test('self-test: flags page.route and context.route mocks', () => {
  const sample = [
    `await page.route('**/api/**', route => route.fulfill({ json: {} }))`,
    `await context.route('**/api/**', route => route.continue())`,
  ].join('\n')
  const violations = findLiveSpecViolations(sample, 'synthetic-route.spec.ts')
  assert.deepEqual(
    violations.map(v => v.rule),
    ['no-page-route', 'no-context-route'],
  )
})

test('self-test: flags page.routeWebSocket and context.routeWebSocket mocks', () => {
  const sample = [
    `await page.routeWebSocket(/\\/ws\\//, ws => ws.close())`,
    `await context.routeWebSocket(/\\/ws\\//, ws => ws.close())`,
  ].join('\n')
  const violations = findLiveSpecViolations(sample, 'synthetic-ws.spec.ts')
  assert.deepEqual(
    violations.map(v => v.rule),
    ['no-page-route-ws', 'no-context-route-ws'],
  )
})

test('self-test: flags test.skip conditioned on missing plugins', () => {
  const sample = [
    `test.skip(!plugins.some(p => p.pluginId === '@kb-labs/agents'), 'Agents is not installed')`,
    `test.skip(!hasAgents, 'missing plugin')`,
    `test.skip(!installedPlugins.length, 'plugin missing')`,
  ].join('\n')
  const violations = findLiveSpecViolations(sample, 'synthetic-skip.spec.ts')
  assert.deepEqual(
    violations.map(v => v.rule),
    ['no-missing-plugin-skip', 'no-missing-plugin-skip', 'no-missing-plugin-skip'],
  )
})

test('self-test: allows standard journey enabled gate, passive waitForResponse, and comments', () => {
  const sample = [
    `// Note: never call page.route('**/api/**') here`,
    `test('ok', async ({ page }) => {`,
    `  test.skip(!enabled, 'Enabled only against a running installed Studio host')`,
    `  const res = page.waitForResponse(r => r.url().includes('/api/v1/projects'))`,
    `  await page.goto('/')`,
    `  await res`,
    `})`,
  ].join('\n')
  const violations = findLiveSpecViolations(sample, 'synthetic-clean.spec.ts')
  assert.deepEqual(violations, [])
})

test('all live-*.spec.ts under e2e/studio/scenarios are unmocked and never skip missing plugins', () => {
  const liveSpecs = collectLiveSpecs(scenariosRoot)
  assert.ok(liveSpecs.length > 0, `Expected at least one live-*.spec.ts under ${scenariosRoot}`)
  const allViolations = liveSpecs.flatMap(filePath =>
    findLiveSpecViolations(readFileSync(filePath, 'utf8'), filePath),
  )
  assert.deepEqual(
    allViolations,
    [],
    `Found forbidden mock/skip patterns in live Studio specs:\n${allViolations
      .map(v => `  ${v.filePath}:${v.line} [${v.rule}] ${v.message}`)
      .join('\n')}`,
  )
})

// Specs currently referenced by tools/kb-journey/suites/studio/*.journey.yaml that
// still intercept routes with page.route/context.route/routeWebSocket. Shrink this
// allowlist as each spec is unmocked in Phase 2 — never add new mocked specs here.
const KNOWN_PHASE2_MOCKED_STUDIO_SPECS = new Set([
  'scenarios/default/cases/activity.spec.ts',
  'scenarios/default/cases/agent-chats.spec.ts',
  'scenarios/default/cases/agent-composer-commands.spec.ts',
  'scenarios/default/cases/agent-controls.spec.ts',
  'scenarios/default/cases/agent-conversation-evidence.spec.ts',
  'scenarios/default/cases/agent-follow.spec.ts',
  'scenarios/default/cases/agent-parallel-tools.spec.ts',
  'scenarios/default/cases/agent-streaming.spec.ts',
  'scenarios/default/cases/marketplace.spec.ts',
  'scenarios/default/cases/navigation-scope.spec.ts',
  'scenarios/default/cases/workflow-collections.spec.ts',
])

function collectStudioJourneySpecRefs() {
  const studioSuitesDir = resolve(scriptDir, '..', '..', '..', 'tools', 'kb-journey', 'suites', 'studio')
  const refs = new Set()
  const refRe = /scenarios\/default\/cases\/[A-Za-z0-9_.-]+\.spec\.ts/g
  for (const entry of readdirSync(studioSuitesDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.journey.yaml')) continue
    const content = readFileSync(join(studioSuitesDir, entry.name), 'utf8')
    let match
    while ((match = refRe.exec(content)) !== null) {
      refs.add(match[0])
    }
  }
  return [...refs].sort()
}

test('studio-live journey specs prohibit new route mocks outside the shrinking Phase 2 allowlist', () => {
  const refs = collectStudioJourneySpecRefs()
  assert.ok(refs.length > 0, 'Expected at least one Studio spec referenced by tools/kb-journey/suites/studio/')

  const unexpectedViolations = []
  const staleAllowlistEntries = []

  for (const ref of refs) {
    const absPath = resolve(scriptDir, '..', ref)
    const violations = findLiveSpecViolations(readFileSync(absPath, 'utf8'), ref)
    const hasRouteMock = violations.some(v => v.rule.startsWith('no-page-route') || v.rule.startsWith('no-context-route'))
    if (KNOWN_PHASE2_MOCKED_STUDIO_SPECS.has(ref)) {
      if (!hasRouteMock) staleAllowlistEntries.push(ref)
    } else if (violations.length > 0) {
      unexpectedViolations.push(...violations)
    }
  }

  for (const allowlisted of KNOWN_PHASE2_MOCKED_STUDIO_SPECS) {
    if (!refs.includes(allowlisted)) {
      staleAllowlistEntries.push(`${allowlisted} (no longer referenced in suites/studio)`)
    }
  }

  assert.deepEqual(
    unexpectedViolations,
    [],
    `Found forbidden mock/skip patterns in non-allowlisted studio-live specs:\n${unexpectedViolations
      .map(v => `  ${v.filePath}:${v.line} [${v.rule}] ${v.message}`)
      .join('\n')}`,
  )
  assert.deepEqual(
    staleAllowlistEntries,
    [],
    `Remove unmocked or unused specs from KNOWN_PHASE2_MOCKED_STUDIO_SPECS:\n  ${staleAllowlistEntries.join('\n  ')}`,
  )
})
