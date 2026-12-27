import { expect, type Page } from '@playwright/test'

export interface StudioMutationHeaderOptions {
  /** Include `Content-Type: application/json`. Defaults to `true`. */
  json?: boolean
}

export interface PageErrorTracker {
  errors: string[]
  assertNone: () => void
}

export interface DeadClickFeedbackOptions {
  timeoutMs?: number
  /** Require both inline alert banner and Ant Design message toast. Defaults to `true`. */
  requireToast?: boolean
  /** Optional text matcher verifying the alert matches the triggered action error. */
  alertText?: string | RegExp
  /** Optional text matcher verifying the toast matches the triggered action error. */
  toastText?: string | RegExp
}

/**
 * Build Origin + CSRF headers from the live browser context cookies so setup
 * and teardown requests against Gateway respect CSRF enforcement.
 */
export async function buildStudioMutationHeaders(
  page: Page,
  gatewayUrl: string,
  options: StudioMutationHeaderOptions = {},
): Promise<Record<string, string>> {
  const normalizedGateway = gatewayUrl.replace(/\/+$/, '')
  const withJson = options.json ?? true
  const cookies = await page.context().cookies(normalizedGateway).catch(() => [])
  const csrf = cookies.find((c) => c.name === 'kb_csrf')?.value
  return {
    Origin: normalizedGateway,
    ...(withJson ? { 'Content-Type': 'application/json' } : {}),
    ...(csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {}),
  }
}

/**
 * Capture uncaught `pageerror` events on a Playwright `Page` and assert none fired.
 */
export function trackPageErrors(page: Page): PageErrorTracker {
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.message))
  return {
    errors,
    assertNone: () => {
      expect(errors, `Unexpected uncaught pageerror(s): ${errors.join('; ')}`).toEqual([])
    },
  }
}

/**
 * Dead-Click invariant guard: after triggering a failing UI action, verify
 * the user sees a visible error alert and (by default) a React 19 message toast.
 */
export async function assertDeadClickFeedback(
  page: Page,
  options: DeadClickFeedbackOptions = {},
): Promise<void> {
  const timeout = options.timeoutMs ?? 10_000
  const requireToast = options.requireToast ?? true
  const alert = options.alertText
    ? page.getByRole('alert').filter({ hasText: options.alertText }).first()
    : page.getByRole('alert').first()
  await expect(alert).toBeVisible({ timeout })
  await expect(alert).toBeInViewport({ timeout })
  if (requireToast) {
    const toast = options.toastText
      ? page.locator('.ant-message-notice').filter({ hasText: options.toastText }).first()
      : page.locator('.ant-message-notice').first()
    await expect(toast).toBeVisible({ timeout })
    await expect(toast).toBeInViewport({ timeout })
  }
}
