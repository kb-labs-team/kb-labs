/**
 * @module @kb-labs/core-ipc/proxy/mcp-proxy
 *
 * Out-of-process IPC proxy for governed outbound MCP client access (ADR-0068).
 */

import type {
  IMcpClient,
  McpChangeProposalInput,
  McpProposalReceipt,
  McpServerSummary,
  McpToolCallInput,
  McpToolCallResult,
  McpToolPage,
  McpToolSearchInput,
} from '@kb-labs/core-platform';
import type { ITransport } from '../transport/transport.js';
import { RemoteAdapter } from './remote-adapter.js';

export class McpProxy
  extends RemoteAdapter<IMcpClient, 'listServers' | 'searchTools' | 'callTool' | 'proposeChange'>
  implements IMcpClient
{
  constructor(transport: ITransport) {
    super('mcp', transport);
  }

  listServers(): Promise<readonly McpServerSummary[]> {
    return this.callRemote('listServers', []) as Promise<readonly McpServerSummary[]>;
  }

  searchTools(input?: McpToolSearchInput): Promise<McpToolPage> {
    return this.callRemote('searchTools', input ? [input] : []) as Promise<McpToolPage>;
  }

  callTool(input: McpToolCallInput): Promise<McpToolCallResult> {
    const { signal: _signal, ...serializable } = input;
    return this.callRemote('callTool', [serializable]) as Promise<McpToolCallResult>;
  }

  proposeChange(input: McpChangeProposalInput): Promise<McpProposalReceipt> {
    return this.callRemote('proposeChange', [input]) as Promise<McpProposalReceipt>;
  }
}
