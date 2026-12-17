/**
 * SecretRedactionGuard — scrubs secrets from tool output before it enters context.
 *
 * Runs on validateOutput only (secrets are typically in responses, not inputs).
 * Sanitizes rather than rejects — the tool call still succeeds, but with
 * the sensitive value replaced so it never reaches the LLM context window.
 */

import type { ToolGuard, ValidationResult, ToolExecCtx } from '../../sdk/index.js';

import { redactToolSecrets } from '../../contracts/tool-secrets.js';
export { redactToolSecrets };

export class SecretRedactionGuard implements ToolGuard {
  readonly name = 'secret-redaction';

  validateOutput(
    _toolName: string,
    output: string,
    _ctx: ToolExecCtx,
  ): ValidationResult {
    const result = redactToolSecrets(output);
    if (result !== output) {
      return { ok: false, reason: 'secrets redacted from output', action: 'sanitize', sanitized: result };
    }
    return { ok: true };
  }
}
