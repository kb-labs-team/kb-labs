# E2E Verification Rules (`e2e/`)

Read [protective-testing-and-zero-mock-e2e.md](../docs/standards/protective-testing-and-zero-mock-e2e.md) before adding or modifying any test under `e2e/`.

- **Zero mocks of KB Labs:** Never call `page.route(`, `context.route(`, `page.routeWebSocket(`, `context.routeWebSocket(`, `vi.mock(`, `jest.mock(`, `setupServer(`, `setupWorker(`, or `nock(` in `e2e/**`. Move fake-data layout/component tests into `studio/app/src/**/__tests__/` or `plugins/<id>/tests/studio/`.
- **Burnlist is shrink-only:** Legacy mocked files in `scripts/checks/e2e-mock-burnlist.json` and `e2e/studio/scripts/check-live-specs-unmocked.test.mjs` (`KNOWN_PHASE2_MOCKED_STUDIO_SPECS`) may only shrink to zero. Never add a new file or raise a count.
- **Zero UI-action bypass:** Trigger the action under test via real DOM interactions (`.click()`, `.fill()`, keyboard) — never assert `.toBeVisible()` on a button and then call `page.evaluate(() => fetch(...))` or `request.post/put/patch/delete` to perform that action.
- **Dead-click guard:** Every active CTA click must assert an observable outcome (navigation, DOM/reload persistence, visible toast, or in-viewport error alert) with zero uncaught `pageerror`s.
- **Exact assertions:** Never use `status() < 500`, `expect(true).toBe(true)`, or `if (await el.isVisible())` to hide missing behavior. Assert exact HTTP status codes and `ErrorEnvelope` `error.code`.
- **Strict 3rd-party doubles:** Local loopback servers standing in for external providers (OAuth IdP, GitHub, S3) must enforce real protocol constraints (e.g. reject `http://` CIMD `client_id`s, require PKCE `S256`).
- **Real stand only:** Never commit hardcoded ports that clash with default stands; use `GATEWAY_URL`/`STUDIO_URL` env vars (and `scripts/dev-stand.sh --net-offset <N>` locally).
- **Sabotage check:** Confirm every new regression/scenario test actually fails when the target handler or guard is temporarily broken.
- **Legacy `e2e/journey/` is frozen:** Add zero new Python tests or fixtures there; author new journeys in `tools/kb-journey/`.
