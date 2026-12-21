interface SecretPattern {
  name: string;
  pattern: RegExp;
  replacement: string | ((match: string, ...args: string[]) => string);
}

const SECRET_PATTERNS: SecretPattern[] = [
  {
    name: 'openai-key',
    pattern: /sk-[A-Za-z0-9_-]{20,}/g,
    replacement: '[REDACTED:openai-key]',
  },
  {
    name: 'anthropic-key',
    pattern: /sk-ant-[A-Za-z0-9_-]{20,}/g,
    replacement: '[REDACTED:anthropic-key]',
  },
  {
    name: 'aws-access-key',
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED:aws-access-key]',
  },
  {
    name: 'aws-secret-key',
    // 40-char base64-ish after common assignment patterns (bounded to avoid ReDoS)
    pattern: /(?:aws[_-]?secret[_-]?(?:access[_-]?)?key|AWS_SECRET)[^\n"'=:]{0,40}["'\s=:]{1,10}([A-Za-z0-9/+]{40})/gi,
    replacement: '[REDACTED:aws-secret]',
  },
  {
    name: 'github-token',
    pattern: /\bgh[pousr]_[A-Za-z0-9]{36}\b/g,
    replacement: '[REDACTED:github-token]',
  },
  {
    name: 'kbl-token',
    pattern: /\bkbl_(?:pat|app|host|enroll)_[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED:kbl-token]',
  },
  {
    name: 'kbrt-token',
    pattern: /\bkbrt_[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED:kbrt-token]',
  },
  {
    name: 'private-key',
    pattern: /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]{1,16384}?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g,
    replacement: '[REDACTED:private-key]',
  },
  {
    name: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED:jwt]',
  },
  {
    name: 'bearer-token',
    pattern: /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
    replacement: 'Bearer [REDACTED]',
  },
  {
    name: 'generic-token',
    // Covers "token: <value>", "api_key: <value>", etc. in YAML/JSON/env output
    pattern: /(?:(?:api[_-]?key|access[_-]?token|auth[_-]?token|bearer[_-]?token|secret[_-]?key)[^\n"']{0,20}["'\s=:]+)([A-Za-z0-9_\-./+]{32,})/gi,
    replacement: (match: string, capture: string) => match.replace(capture, '[REDACTED]'),
  },
];

export function redactToolSecrets(output: string): string {
  let result = output;

  for (const { pattern, replacement } of SECRET_PATTERNS) {
    if (typeof replacement === 'string') {
      result = result.replace(pattern, replacement);
    } else {
    result = result.replace(pattern, replacement as (match: string, ...args: string[]) => string);
    }
  }
  return result;
}
