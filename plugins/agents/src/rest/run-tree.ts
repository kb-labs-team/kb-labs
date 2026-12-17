import type { AgentEvent, RunTreeNode } from '../contracts/index.js';

export function buildRunTree(events: AgentEvent[], liveRunId?: string): RunTreeNode[] {
  const nodes = new Map<string, RunTreeNode>();
  for (const event of events) {
    if (!event.agentId) { continue; }
    if (event.type === 'agent:start') {
      nodes.set(event.agentId, {
        id: event.agentId, parentId: event.parentAgentId, runId: event.runId,
        task: event.data.task, startedAt: event.timestamp,
        status: liveRunId && event.runId === liveRunId ? 'running' : 'interrupted',
        children: [],
      });
    } else {
      const node = nodes.get(event.agentId);
      if (!node) { continue; }
      if (event.type === 'agent:end') {
        node.status = event.data.success ? 'completed' : 'failed';
        node.completedAt = event.timestamp;
        node.summary = event.data.summary;
      } else if (event.type === 'agent:error' && !event.data.recoverable) {
        node.status = 'failed';
        node.completedAt = event.timestamp;
        node.summary = event.data.error;
      }
    }
  }
  const roots: RunTreeNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.parentId ? nodes.get(node.parentId) : undefined;
    if (parent) { parent.children.push(node); } else { roots.push(node); }
  }
  return roots;
}

export function findRunNode(nodes: RunTreeNode[], id: string): RunTreeNode | undefined {
  for (const node of nodes) {
    if (node.id === id) { return node; }
    const child = findRunNode(node.children, id);
    if (child) { return child; }
  }
  return undefined;
}
