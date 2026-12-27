---
name: testing
description: Unified KB Labs protective testing guide — layer contracts, surface recipes, zero-mock E2E rules, and shared testing packages
globs:
  - "**/*.test.ts"
  - "**/*.test.tsx"
  - "**/*.spec.ts"
  - "**/__tests__/**"
  - "**/tests/**"
  - "**/*.test.go"
  - "**/e2e/**"
  - "**/tools/kb-journey/**"
---
# KB Labs Testing Strategy (Claude Adapter)

Canonical skill (source of truth): [`.agents/skills/kb-labs-testing/SKILL.md`](../../.agents/skills/kb-labs-testing/SKILL.md).
Full surface recipes: [`.agents/skills/kb-labs-testing/references/surface-recipes.md`](../../.agents/skills/kb-labs-testing/references/surface-recipes.md).
Shared testing packages & 2-Use extraction guide: [`.agents/skills/kb-labs-testing/references/testing-packages-and-evolution.md`](../../.agents/skills/kb-labs-testing/references/testing-packages-and-evolution.md).
Normative standard: [`docs/standards/protective-testing-and-zero-mock-e2e.md`](../../docs/standards/protective-testing-and-zero-mock-e2e.md).

## Non-Negotiable Rules

- **ZERO mocks** of KB Labs APIs, UI, or WebSockets inside `e2e/**` or `tools/kb-journey/**` (`0` `page.route`, `context.route`, `routeWebSocket`, `vi.mock`, `MSW`, `nock`).
- **ZERO UI-button bypasses** (`page.evaluate(fetch)` or `request.post/put/patch/delete` after `.toBeVisible()`). Click the real button and assert visible UI outcome + persisted backend state.
- **NO `vi.mock('../../http-client.js')` or mocking own `core/`** in CLI/REST handler tests. Use real `core/` + honest in-memory/temp-FS doubles (`@kb-labs/sdk/testing`).
- **Strict 3rd-party protocol doubles** (reject `http://` CIMD `client_id` in OAuth, enforce PKCE `S256`).
- **ZERO vacuous assertions** (`expect(true).toBe(true)`, `status() < 500`, `if (await el.isVisible())`, mock-call-only checks). Sabotage-check regression tests before closing.
- **2-Use Extraction Law:** Extract helpers needed in 2+ test files into the owning shared testing package (`@kb-labs/core-platform/{noop,inmemory}`, `@kb-labs/sdk/testing`, `@kb-labs/shared-testing*`, `@kb-labs/shared-testing-e2e`, `@kb-labs/e2e-shared`, or `tools/kb-journey/internal/fixtures`).

## V3 Plugin CLI Handler Template (Unmocked Core)

```typescript
// plugins/<id>/tests/cli/<command>.cli.test.ts
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCapturedUI,
  createInMemoryDocumentDatabase,
  createTestContext,
  mockCLIInput,
} from '@kb-labs/sdk/testing';
import type { CommandFailure } from '@kb-labs/sdk/contracts';
import myCommand from '../../src/cli/commands/my-command.js';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

describe('<command>', () => {
  it('persists state and emits --json output', async () => {
    const db = createInMemoryDocumentDatabase();
    const { ui, captured } = createCapturedUI();
    const { ctx, cleanup } = createTestContext({ ui, platform: { documentDatabase: db } });
    cleanups.push(cleanup);

    const result = await myCommand.execute(ctx as never, mockCLIInput({ flags: { json: true } }) as never);
    expect(result.ok).toBe(true);
    expect(captured.json[0]).toMatchObject({ ok: true });
    expect(await db.find('items', {})).toHaveLength(1);
  });

  it('returns typed CommandFailure with zero side effects on invalid input', async () => {
    const db = createInMemoryDocumentDatabase();
    const { ui } = createCapturedUI();
    const { ctx, cleanup } = createTestContext({ ui, platform: { documentDatabase: db } });
    cleanups.push(cleanup);

    const result = (await myCommand.execute(ctx as never, mockCLIInput({ flags: { name: '', json: true } }) as never)) as CommandFailure;
    expect(result).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });
    expect(await db.find('items', {})).toHaveLength(0);
  });
});
```

Handlers return `CommandResult` (`{ ok: true, result?, meta? }` or `{ ok: false, error }`) — not `exitCode`. For thin daemon-client CLI commands, add a real binary `./kb <cmd> --json` check in `tools/kb-journey/suites/` or `e2e/<domain>/`.

## Canonical Shared Packages Quick Map

| Layer | Import from |
|---|---|
| `core/*` (`L0`/`L1`) | `@kb-labs/core-platform/noop`, `@kb-labs/core-platform/inmemory`, `@kb-labs/core-platform/adapters/contract` |
| `plugins/*` (V3) | `@kb-labs/sdk/testing` |
| `services/*`, `adapters/*`, `cli/*` | `@kb-labs/shared-testing`, `@kb-labs/shared-testing-platform` |
| `e2e/*` (Playwright) | `@kb-labs/e2e-shared` (`urls`, `auth`, `strict-oauth-loopback`, `studio-guards`), `@kb-labs/shared-testing-e2e` (SSE/WS, `KbDevController`) |
| `tools/kb-journey/*` | `tools/kb-journey/internal/fixtures` |

## Verification Commands

```bash
node scripts/checks/check-e2e-zero-mocks.mjs
node --test scripts/checks/check-e2e-zero-mocks.test.mjs e2e/studio/scripts/check-live-specs-unmocked.test.mjs
node scripts/test-catalog.mjs --check
pnpm --filter <pkg> test
```
