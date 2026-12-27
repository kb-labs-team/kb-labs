import {
  CODESPACES_URL,
  DOCS_URL,
  GITHUB_TELEMETRY_SOURCE_URL,
  GITHUB_URL,
  INSTALL_SCRIPT_URL,
  SITE_URL,
} from '@/lib/site-config';

export const dynamic = 'force-static';

export function GET() {
  const body = `# KB Labs

> Apache-2.0 self-hosted Studio and MCP plugin platform for reliable AI engineering.

KB Labs gives coding agents (built-in worktree agent or external Claude Code, Codex, and Cursor) local RAG, code review, commits, releases, and approval-gated workflows — behind declarative capability manifests, with zero cloud lock-in.

## Quick install (macOS & Linux, ~2 min)

\`\`\`bash
curl -fsSL ${INSTALL_SCRIPT_URL} | sh
kb-create
\`\`\`

No Docker, no Qdrant, and no required API key just to boot. Starts with local SQLite and filesystem defaults.

## Five official Release 1 plugins

- \`@kb-labs/agents\`: Built-in coding agent in isolated git worktrees, live streaming, Correct/Queue, Ask/Auto/Full approvals, skills (\`$skill\`), AGENTS.md editor, MCP server settings with token estimates and bounded search-and-call for catalogs >32 tools.
- \`@kb-labs/mind\`: Local semantic RAG and grounded Q&A on built-in SQLite vector store (no Docker or Qdrant).
- \`@kb-labs/ops\`: Infrastructure status, container diagnostics, backups, and TLS endpoint checks.
- \`@kb-labs/commit\`: Groups repository changes into reviewable conventional commits with Studio UI.
- \`@kb-labs/release\`: Version planning, checks, changelog preview, pack validation, and approval-gated workflow templates.

## Core architecture

- **1 handler -> 4 surfaces:** One typed TypeScript plugin (\`manifest.ts\` + \`defineHandler\`) exposes CLI command, Studio UI page, Workflow step, and a permissioned Auto-MCP tool.
- **Capability manifests:** Plugins declare exact \`env\`, \`network\`, \`shell\`, and \`platform\` capabilities. Agents call typed commands without raw \`.env\` secrets.
- **MCP token control:** Inspect estimated catalog token cost per MCP server and automatically switch catalogs >32 tools to bounded search and call. Project MCP is intentionally disabled inside isolated git worktrees.
- **Trust-tiered execution:** \`in-process\`, \`subprocess\`, and \`worker-pool\` in Release 1 for fast local execution against agent mistakes; \`container\` backend in Release 2 for untrusted code and CI.
- **Thin control plane + \`backend.execute\`:** Control plane runs on a laptop or 4 vCPU / 8 GB VPS. Heavy jobs route through \`backend.execute\` to remote pay-as-you-go compute nodes without rewriting plugins.
- **Unified Gateway & \`@kb-labs/platform-client\`:** Shared LLM gateway, adapter upstreaming, redacted logs, and typed client access to all bound adapters.

## Privacy & License

- License: Apache-2.0 (with \`TRADEMARK.md\` brand policy).
- Telemetry: Zero phone-home telemetry inside the installed platform. Optional opt-in anonymous install diagnostics in \`kb-create\` only (source: ${GITHUB_TELEMETRY_SOURCE_URL}).

## Key links

- Website: ${SITE_URL}
- Install: ${SITE_URL}/en/install
- Compare: ${SITE_URL}/en/compare
- About: ${SITE_URL}/en/about
- Docs: ${DOCS_URL}
- GitHub: ${GITHUB_URL}
- Codespaces: ${CODESPACES_URL}
`;

  return new Response(body, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
