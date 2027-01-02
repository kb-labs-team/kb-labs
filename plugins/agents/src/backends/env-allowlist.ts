/**
 * Positive environment allowlist for local CLI vendor subprocesses (`S-413.4`).
 *
 * Unlike denylists (which leak unknown tokens/credentials and loader vars),
 * only minimal POSIX runtime keys are forwarded. Platform secrets (`KB_*`,
 * `GATEWAY_*`), provider API keys, and injection vars are excluded by default.
 */

const ALLOWED_CLI_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
]);

export function buildCliAllowedEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of ALLOWED_CLI_ENV_KEYS) {
    const value = baseEnv[key];
    if (typeof value === 'string') {
      result[key] = value;
    }
  }
  return result;
}
