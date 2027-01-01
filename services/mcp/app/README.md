# @kb-labs/mcp-app

MCP runs as a module in each project runtime. The host starts the runtime for
the project named in the URL and forwards Streamable HTTP to the MCP module.

```text
POST http://127.0.0.1:4000/api/v1/projects/<project-id>/mcp
```

Local installations accept requests without a token and keep the host on
loopback. Secured installations require a Bearer token issued by the gateway;
MCP verifies it with the same gateway JWT configuration. There is no standalone
MCP port in the installed host topology.

The `./project-module` package entry exports the project-runtime module setup.
The standalone executable remains a development service entry point.

## Read a project log summary in Studio

1. Open **Platform settings → MCP servers** and select the local project. Choose
   **Connect built-in KB Labs MCP** and confirm activation. This starts with
   an empty tool allowlist.
2. Edit **KB Labs**, select **Test connection**, then **Confirm connection**.
   Select `kb-labs__logs_summary`, choose **Save server** and review the
   activation prompt.
3. In a project checkout chat, ask for warning and error counts for a UTC
   interval. For example, “Summarize project logs from 2026-12-28T20:00:00Z
   to 2026-12-28T20:26:00Z using KB Labs MCP.” Approve the call when prompted.

The tool requires the same operator permission as the REST logs view. It counts
records tagged with the selected project, lists up to ten sources each for warnings and for errors (including fatal errors), and
returns a timestamped example without the message body. Untagged platform
records are excluded. If `complete` is false, use a shorter interval. Each
request inspects at most 1,000 records at warning level or above. Set `source` to an exact source such as `kb-host` to narrow the results. Isolated worktree chats omit project MCP.

## Use the same selection from the CLI

From the same checkout and platform home, run
`kb agent run --tool-policy=ask --task="Summarize project warnings for the past hour"`.
Open the request in Studio Activity, review the operation in the agent session
and approve it once. On the local development stand use
`scripts/dev-stand.sh kb --net-offset 20 agent run --tool-policy=ask --task="Summarize project warnings for the past hour"`
with the offset of your running stand.

To inspect a workflow, select `workflow__workflow_defs_view`. Its execution
summary includes ordered steps, dependencies and effective continuation flags.
For plugin previews select `kb-labs__scaffold_preview`. Request a plugin name
and blocks to get the generator's dry-run command, file paths and Studio wiring.
Neither operation runs a workflow or writes generated files.
