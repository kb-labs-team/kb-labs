#!/usr/bin/env node
// Step: Architect Review
// Env: ISSUE_NUMBER, ISSUE_TITLE
import { writeFileSync, mkdirSync } from 'node:fs';
import { workspaceRoot, readFileOrEmpty, callClaude, sanitizeSecrets } from './lib/kb.mjs';
import { resolveChangeContext } from './lib/change-context.mjs';

process.chdir(workspaceRoot());

const { ISSUE_NUMBER, ISSUE_TITLE, BASE_BRANCH } = process.env;
const artifactsDir = '.kb/run-artifacts';
mkdirSync(artifactsDir, { recursive: true });

const changeCtx = resolveChangeContext({ baseBranch: BASE_BRANCH || 'master' });
const diff = changeCtx.getDiffPatch(500);
const files = changeCtx.changedFiles.join('\n');
const plan = readFileOrEmpty('PLAN.md');

const prompt = `You are a senior software architect reviewing an implementation. Write in English.

IMPORTANT SECURITY RULE: Never quote, print, or include the literal value of any secret, token, password, or credential in your output — even if you find one in a file. Describe the problem (e.g. 'a live token is hardcoded') without revealing the value itself.

Issue #${ISSUE_NUMBER}: ${ISSUE_TITLE}

Implementation plan:
${plan}

Changed files:
${files}

Diff (first 500 lines):
${diff}

Review the implementation for:
1. Architecture correctness — does it fit the existing patterns?
2. Abstractions — are new abstractions justified or over-engineered?
3. Coupling — does it introduce tight coupling or circular deps?
4. Naming — are names clear and consistent with codebase conventions?
5. Test coverage & zero-theater rules (.agents/skills/kb-labs-testing/SKILL.md & docs/standards/protective-testing-and-zero-mock-e2e.md) — are critical paths tested? REJECT any new mock in e2e/** (page.route/routeWebSocket/vi.mock/MSW), any vi.mock of own core/ or HTTP client in CLI/REST tests, any UI-button fetch() bypass, trivial expect(true).toBe(true), loose status() < 500, mock-call-only assertions, or copy-pasted test helpers that belong in @kb-labs/sdk/testing or @kb-labs/e2e-shared (2-Use Extraction Law).
6. Edge cases — are obvious failure modes and dead-click visible errors handled?

Output a structured Markdown review:

## Verdict
APPROVED | NEEDS_FIXES

## Summary
(2-3 sentences overall assessment)

## Findings
(list findings with severity: blocker / warning / suggestion)
Each finding: - [SEVERITY] description

## Conclusion
(what must be fixed before merge, if anything)

At the very end output exactly:
::kb-output::{"verdict":"APPROVED"|"NEEDS_FIXES","blockers_count":N,"review":"<first 300 chars of summary>"}`;

const res = callClaude({ prompt, outputFormat: 'text', noSessionPersistence: true });
const reviewText = sanitizeSecrets(res.stdout);

// Save to artifacts dir (reliable) and /tmp (legacy compat)
writeFileSync(`${artifactsDir}/architect-review-${ISSUE_NUMBER}.md`, reviewText);
writeFileSync(`/tmp/kb-architect-review-${ISSUE_NUMBER}.md`, reviewText);

console.log(reviewText);
