#!/usr/bin/env node
// Step: Agent Implements
// Env: ISSUE_NUMBER, ISSUE_TITLE, IMPL_FEEDBACK, PLAN_SESSION_ID
import { workspaceRoot, callClaude, parseClaudeJson, emitKbOutput } from './lib/kb.mjs';

process.chdir(workspaceRoot());

const { IMPL_FEEDBACK, PLAN_SESSION_ID } = process.env;

const selfVerifyInstructions = `
Self-verification (do this before finishing):
1. Run: kb-devkit run build --affected
   If build fails, fix all errors before proceeding.
2. Run tests for affected packages: pnpm --filter <affected-package> test (and test:cli when present). Never swallow errors with 2>/dev/null.
   If tests fail, fix them — do not skip, weaken, or delete tests to make them pass.
3. Follow .agents/skills/kb-labs-testing/SKILL.md and docs/standards/protective-testing-and-zero-mock-e2e.md:
   - Reuse canonical shared packages (@kb-labs/sdk/testing for plugins, @kb-labs/e2e-shared & @kb-labs/shared-testing-e2e for E2E, @kb-labs/core-platform/{noop,inmemory} for core/*). Extract helpers repeated in 2+ files into the owning shared package.
   - ZERO mocks (page.route, context.route, routeWebSocket, vi.mock, MSW, nock) in e2e/** or tools/kb-journey/**, and never vi.mock('../../http-client.js') or own core/ in CLI/REST tests.
   - Trigger UI actions through real DOM clicks/fills — never bypass buttons with page.evaluate(fetch) or request.post().
   - No expect(true).toBe(true), status() < 500, or conditional if (isVisible()) assertions.
   - Sabotage-check regression tests: confirm the test fails if the fix/handler is broken, then revert.
4. Do a quick smoke check: try the feature manually if a service is running (checking active buttons never fail silently).
Only finish when you are personally confident the implementation is correct.`;

let res;
if (IMPL_FEEDBACK) {
  const prompt = `The user reviewed the implementation and requested corrections. Write in English.

${IMPL_FEEDBACK}

Working directory: ${process.cwd()}

Look at git diff HEAD~1 to understand what was previously implemented.
Make the requested changes.
${selfVerifyInstructions}
Do NOT commit — just make the changes.
End with a short summary of what you changed and how you verified it.`;

  res = callClaude({ prompt, outputFormat: 'json', mergeStderr: true });
} else {
  const prompt = `The plan you created has been approved. Now implement it exactly as planned. Write summaries in English.

Working directory: ${process.cwd()}

Instructions:
1. Follow your plan step by step — do not deviate.
2. Make all necessary code changes.
3. Write or update tests that cover the new behaviour.
${selfVerifyInstructions}
4. Do NOT commit — just make the changes.
End with a short summary of what you changed and how you verified it.`;

  res = callClaude({ prompt, resume: PLAN_SESSION_ID || undefined, outputFormat: 'json', mergeStderr: true });
}

const { result: summary, sessionId } = parseClaudeJson(res.stdout);

// Output sessionId and summary
emitKbOutput({ sessionId });
emitKbOutput({ summary: summary.slice(-2000) });
