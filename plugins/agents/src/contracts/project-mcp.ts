export interface BuiltinMcpEndpoint {
  id: 'kb-labs';
  name: 'KB Labs';
  transport: 'http';
  url: string;
}
export interface McpServerConfig {
  id: string;
  name: string;
  transport: 'stdio' | 'sse' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  envRefs?: Record<string, string>;
  headerRefs?: Record<string, string>;
  enabled: boolean;
  allowedTools: string[];
}
export type McpOperation = 'add' | 'update' | 'remove';
export interface McpProposal {
  id: string;
  operation: McpOperation;
  serverId: string;
  config?: McpServerConfig;
  status: 'pending' | 'approved' | 'declined';
  createdAt: string;
  sessionId?: string;
}
export interface McpDiscovery {
  serverId: string;
  tools: Array<{ name: string; description?: string; inputSchema: Record<string, unknown>; definitionTokens: number }>;
  definitionTokens: number;
}
