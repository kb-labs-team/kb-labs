# @kb-labs/testing-doubles

Zero-dependency TypeScript client and process manager for the shared Go external-service protocol double pool (`tools/kb-testservices`, schema `kb.test-services/v1`).

## Services

- `llm` — OpenAI (`/v1/chat/completions`, `/v1/embeddings`) and Anthropic/VibeProxy (`/v1/messages`) with SSE streaming, tool-call scenarios, and strict auth.
- `github` — REST + GraphQL + App installation token exchange + HMAC-SHA256 webhooks.
- `s3` — Path-style S3-compatible store with SigV4 prefix checks, `ListObjectsV2`, and `If-None-Match: *` (`412`).
- `telegram` — Bot API (`/bot<token>/<method>`) with token redaction and strict `401`/`400` validation.
- `netproxy` — Reverse proxy wrapping any upstream HTTP URL with programmable faults and traffic capture.

## Usage

```ts
import { startTestServicesPool } from '@kb-labs/testing-doubles';

const pool = await startTestServicesPool();
try {
  const s3 = await pool.client.acquire({ kind: 's3', name: 'my-test' });
  // Pass s3.env to the adapter under test...
} finally {
  await pool.stop();
}
```

## Binary Resolution

`resolveTestServicesBinary()` resolves the `kb-testservices` executable in order:

1. Explicit `binaryPath` option passed to `startTestServicesPool()`.
2. `KB_TESTSERVICES_BIN` environment variable.
3. Upward search for `tools/kb-testservices/kb-testservices` (or `.exe` on Windows).
4. On-demand atomic build via `go build` when `tools/kb-testservices/go.mod` is found.
