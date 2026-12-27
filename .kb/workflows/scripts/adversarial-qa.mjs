#!/usr/bin/env node
// Step: Adversarial QA
// Env: ISSUE_NUMBER, ISSUE_TITLE
import { writeFileSync, mkdirSync } from 'node:fs';
import { workspaceRoot, readFileOrEmpty, callClaude, sanitizeSecrets } from './lib/kb.mjs';
import { resolveChangeContext } from './lib/change-context.mjs';

process.chdir(workspaceRoot());

const { ISSUE_NUMBER, ISSUE_TITLE, BASE_BRANCH } = process.env;
const artifactsDir = '.kb/run-artifacts';
mkdirSync(artifactsDir, { recursive: true });

const changeCtx = resolveChangeContext({ baseBranch: BASE_BRANCH || 'master' });
const plan = readFileOrEmpty('PLAN.md');
const diff = changeCtx.diffStat;
const files = changeCtx.changedFiles.join('\n');

const prompt = `You are an adversarial QA engineer. Write in English.

IMPORTANT SECURITY RULE: Never quote, print, or include the literal value of any secret, token, password, or credential in your output — even if you find one in a file. Describe the problem without revealing the value.
Your job is NOT to verify the happy path. Your job is to BREAK the implementation.

Issue #${ISSUE_NUMBER}: ${ISSUE_TITLE}

What was implemented (plan):
${plan}

Changed files:
${files}

Diff stat:
${diff}

Working directory: ${process.cwd()}

You have full access to:
- CLI: pnpm kb <command>, curl, gh
- Running services (check with: pnpm kb status or curl http://localhost:4000/health)
- Git history: git log, git diff
- Source code: read any file

Your responsibilities:

PART 1 — Test coverage audit:
1. Read every new/changed test file
2. Check: do tests cover the happy path? edge cases? failure modes?
3. Run the tests: pnpm --filter <affected-package> run test:cli 2>/dev/null
4. Check if tests actually fail when you break the code (mutation check — comment out
   a key line / onClick handler and run tests, see if they catch it, then revert)
5. Flag: missing tests, tests that always pass regardless, tests that test nothing real,
   ANY mock in e2e/** (page.route/context.route/routeWebSocket/vi.mock/MSW), UI-button
   bypasses (page.evaluate(fetch) or request.* instead of .click()), dead clicks (no
   visible outcome or in-viewport error), loose status() < 500, expect(true).toBe(true),
   overly permissive 3rd-party protocol stubs (e.g. accepting http:// CIMD in OAuth),
   vi.mock of own core/ or HTTP client in CLI/REST tests, and copy-pasted helpers
   that should live in @kb-labs/sdk/testing or @kb-labs/e2e-shared (2-Use Extraction Law).

PART 2 — Adversarial attacks:
1. Read the changed files to understand exactly what was implemented
2. Start relevant services if not running (use \`scripts/dev-stand.sh start\` from the workspace root)
3. Try to break it — attack vectors:
   - Invalid / empty / null inputs
   - Boundary values (0, -1, max int, empty string, very long strings)
   - Missing required fields
   - Wrong types
   - Concurrent / rapid repeated calls
   - Calling things in wrong order
   - Triggering the feature from unexpected states
   - Partial failure scenarios
   - Uncaught exceptions or unhandled edge cases
4. For each attack: describe what you tried, what you expected, what actually happened
5. If you find a real bug: reproduce it reliably and document exact steps

Output a Markdown report:

## Verdict
PASSED | BUGS_FOUND

## Test Coverage Assessment
- Tests written: yes/no
- Coverage quality: strong / adequate / weak / none
- Tests actually catch failures: yes / no / partially
- Missing: (list what's not covered)

## Attack Summary
(what you tried overall)

## Findings
(for each issue found — both coverage gaps and runtime bugs)
### [BUG|WEAK_TEST|MISSING_TEST|WARNING] Title
- **Type**: runtime bug / coverage gap / false test
- **Attack / observation**: what you did or found
- **Expected**: what should happen
- **Actual**: what happened
- **Severity**: critical / major / minor
- **Reproduce**: exact command or steps

## Conclusion
(overall assessment — is this safe to ship?)

At the very end output exactly:
::kb-output::{"verdict":"PASSED"|"BUGS_FOUND","bugs_count":N,"report":"<2-3 sentence summary>"}`;

const res = callClaude({ prompt, outputFormat: 'text', noSessionPersistence: true });
const qaText = sanitizeSecrets(res.stdout);

// Save to artifacts dir (reliable) and /tmp (legacy compat)
writeFileSync(`${artifactsDir}/qa-report-${ISSUE_NUMBER}.md`, qaText);
writeFileSync(`/tmp/kb-qa-report-${ISSUE_NUMBER}.md`, qaText);

console.log(qaText);
