/**
 * @module @kb-labs/adapters-telegram
 * Telegram INotifierChannel implementation.
 *
 * Rate limit: Telegram Bot API global limit ≈ 30 messages/second.
 * This adapter relies on ResourceBroker (QueuedNotifierChannel) for rate limiting and retry.
 *
 * Risks addressed:
 *   R4 — body truncated to 3800 chars to stay within Telegram's 4096-char limit
 *   R5 — title/body HTML-escaped (parse_mode: HTML)
 *   R6 — AbortSignal.timeout(10_000) prevents infinite hang
 */

import type { INotifierChannel, NotificationCapability, NotificationEvent } from '@kb-labs/sdk/adapters';

export { manifest } from './manifest.js';

export interface TelegramChannelConfig {
  botToken: string;
  /** Chat, group, or channel ID. Groups use negative IDs like "-1001234567890". */
  chatId: string;
  /** Optional Bot API base URL override (defaults to TELEGRAM_API_BASE_URL or https://api.telegram.org). */
  apiBaseUrl?: string;
}

const MAX_BODY_CHARS = 3800;
const MAX_DISPLAY_CHARS = 4096;
const TRUNCATION_SUFFIX = '\n…(truncated)';
const BOT_TOKEN_RE = /^[A-Za-z0-9:_-]+$/;

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeHtmlAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function sanitizeActionUrl(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return rawUrl;
  } catch {
    return undefined;
  }
}

function truncateCodePoints(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) {
    return '';
  }
  const codePoints = Array.from(text);
  if (codePoints.length <= maxCodePoints) {
    return text;
  }
  return codePoints.slice(0, maxCodePoints).join('');
}

function codePointLength(text: string): number {
  return Array.from(text).length;
}

function formatMessage(event: NotificationEvent): string {
  let rawTitle = event.title;
  let rawBody = event.body;
  const rawActionLabel = event.action?.label;
  const safeActionUrl = event.action ? sanitizeActionUrl(event.action.url) : undefined;

  // Enforce Telegram's 4096 display-text limit on unescaped Unicode code points
  // across title + body + action label (plus joining newlines), never splitting
  // surrogate pairs or HTML entities.
  let remaining = MAX_DISPLAY_CHARS;
  if (codePointLength(rawTitle) > remaining) {
    rawTitle = truncateCodePoints(rawTitle, remaining);
  }
  remaining -= codePointLength(rawTitle);

  let actionDisplay = '';
  if (rawActionLabel !== undefined && rawActionLabel.length > 0 && remaining > 1) {
    const maxActionLen = Math.max(0, remaining - 1);
    const trimmedLabel = truncateCodePoints(rawActionLabel, maxActionLen);
    actionDisplay = trimmedLabel;
    remaining -= 1 + codePointLength(trimmedLabel);
  }

  const bodyBudget = Math.min(MAX_BODY_CHARS, Math.max(0, remaining - 1));
  if (codePointLength(rawBody) > bodyBudget) {
    const suffixLen = codePointLength(TRUNCATION_SUFFIX);
    if (bodyBudget > suffixLen) {
      rawBody = truncateCodePoints(rawBody, bodyBudget - suffixLen) + TRUNCATION_SUFFIX;
    } else if (bodyBudget === MAX_BODY_CHARS) {
      rawBody = truncateCodePoints(rawBody, MAX_BODY_CHARS) + TRUNCATION_SUFFIX;
    } else {
      rawBody = truncateCodePoints(rawBody, bodyBudget);
    }
  } else if (codePointLength(event.body) > MAX_BODY_CHARS) {
    rawBody = truncateCodePoints(event.body, MAX_BODY_CHARS) + TRUNCATION_SUFFIX;
  }

  const parts = [`<b>${escapeHtml(rawTitle)}</b>`, escapeHtml(rawBody)];
  if (event.action && actionDisplay.length > 0) {
    if (safeActionUrl !== undefined) {
      parts.push(`<a href="${escapeHtmlAttr(safeActionUrl)}">${escapeHtml(actionDisplay)}</a>`);
    } else {
      parts.push(escapeHtml(actionDisplay));
    }
  }
  return parts.join('\n');
}

interface TelegramErrorResponse {
  ok?: boolean;
  description?: string;
  parameters?: {
    retry_after?: number;
  };
}

class TelegramChannel implements INotifierChannel {
  readonly id: string;
  readonly capabilities: NotificationCapability[] = ['realtime', 'rich', 'interactive'];
  /** Telegram Bot API global rate limit ~30 req/s. */
  readonly rateLimit = 30;

  constructor(
    private config: TelegramChannelConfig,
    id: string
  ) {
    this.id = id;
  }

  private redactSecret(text: string): string {
    let sanitized = text.replace(/\/bot[^/\s?#]+/gi, '/bot[REDACTED]');
    if (this.config.botToken) {
      sanitized = sanitized.split(this.config.botToken).join('[REDACTED]');
    }
    return sanitized;
  }

  isAvailable(): boolean {
    return Boolean(
      this.config.botToken
      && BOT_TOKEN_RE.test(this.config.botToken)
      && this.config.chatId,
    );
  }

  async send(event: NotificationEvent): Promise<void> {
    if (!this.config.botToken || !BOT_TOKEN_RE.test(this.config.botToken)) {
      const error = new Error('Telegram configuration error: invalid bot token format') as Error & { retryable?: boolean };
      error.retryable = false;
      throw error;
    }

    const baseUrl = (
      this.config.apiBaseUrl
      ?? process.env.TELEGRAM_API_BASE_URL
      ?? 'https://api.telegram.org'
    ).replace(/\/+$/, '');
    const url = `${baseUrl}/bot${this.config.botToken}/sendMessage`;

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: this.config.chatId,
          text: formatMessage(event),
          parse_mode: 'HTML',
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      // Network error or timeout — retryable; redact token/URL from message.
      const baseError = err instanceof Error ? err : new Error(String(err));
      const redacted = new Error(`Telegram fetch failed: ${this.redactSecret(baseError.message)}`);
      throw redacted;
    }

    const rawBody = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
    let parsed: TelegramErrorResponse | undefined;
    if (rawBody) {
      try {
        parsed = JSON.parse(rawBody) as TelegramErrorResponse;
      } catch {
        // Non-JSON response body
      }
    }

    if (!response.ok || parsed?.ok === false) {
      const details = parsed?.description ?? rawBody;
      const statusLabel = response.ok ? `${response.status} (ok=false)` : String(response.status);
      const error = new Error(
        `Telegram API error ${statusLabel}: ${this.redactSecret(details)}`,
      ) as Error & { retryable?: boolean; retryAfterMs?: number };

      if (response.status === 429) {
        const retryAfter = parsed?.parameters?.retry_after;
        if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter >= 0) {
          error.retryAfterMs = retryAfter * 1000;
        }
        throw error;
      }
      // 5xx are retryable; 4xx and HTTP 200 ok=false are not.
      if (response.status >= 500) {
        throw error;
      }
      error.retryable = false;
      throw error;
    }
  }
}

/**
 * Create a Telegram INotifierChannel.
 * Pass the config key (e.g. 'telegram-ops') as `id` so the router can match it to routing rules.
 */
export function createTelegramChannel(
  config: TelegramChannelConfig,
  id: string
): INotifierChannel {
  return new TelegramChannel(config, id);
}

/** Standard channel factory name — used by loader resolution. */
export const createChannel = createTelegramChannel;
