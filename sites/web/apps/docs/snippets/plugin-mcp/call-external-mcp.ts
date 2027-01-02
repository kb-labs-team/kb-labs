import { defineCommand, useMcp } from '@kb-labs/sdk';

export const fetchIssuesCommand = defineCommand({
  id: 'release-notes:issues',
  description: 'List open milestone issues through a governed MCP server',
  handler: {
    async execute(ctx) {
      const mcp = useMcp();
      if (!mcp) {
        ctx.ui.warn('Outbound MCP client is not configured in this runtime scope');
        return { exitCode: 1 };
      }

      const page = await mcp.searchTools({ serverId: 'github', query: 'issues' });
      const result = await mcp.callTool({
        serverId: 'github',
        toolName: 'list_issues',
        arguments: { state: 'open' },
      });
      ctx.ui.info(`Matched ${page.total} GitHub tool(s); received ${result.content.length} block(s)`);
      return { exitCode: 0 };
    },
  },
});
