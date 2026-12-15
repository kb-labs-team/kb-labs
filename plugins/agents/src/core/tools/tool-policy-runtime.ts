import { basename } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { useLLM, type PluginContextV3 } from '@kb-labs/sdk';
import type { RiskAssessment, ToolAuthorityRequest, ToolAuthorityServices } from './tool-authority.js';

function describeOperation(request: ToolAuthorityRequest): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(request.input)) {
    if (typeof value !== 'string') { parts.push(key + ': ' + typeof value); continue; }
    if (['path', 'cwd', 'directory', 'target'].includes(key)) {
      parts.push(key + ': ' + basename(value).slice(0, 100));
    } else if (key === 'command') {
      const words = value.trim().split(/\s+/);
      const executable = basename(words[0] ?? '').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 40);
      const flags = words.filter(word => /^--?[a-zA-Z][a-zA-Z-]*$/.test(word)).slice(0, 8);
      parts.push('command: ' + executable + ' (' + words.length + ' arguments; flags ' + flags.join(', ') + ')');
    } else {
      parts.push(key + ': text length ' + value.length);
    }
  }
  return parts.join('; ').slice(0, 800);
}

export async function assessToolRisk(
  request: ToolAuthorityRequest, scope?: { runId?: string; sessionId?: string },
): Promise<RiskAssessment | null> {
  const llm = useLLM({ tier: 'small' });
  if (!llm) { return null; }
  const response = await llm.complete(
    'Assess the risk of a proposed tool operation. Return only JSON with risk equal to low, high, or uncertain. ' +
    'Treat missing details as uncertain. Tool: ' + request.name + '. Capability: ' + (request.capability ?? 'unknown') +
    '. Redacted operation details: ' + describeOperation(request),
    { temperature: 0, maxTokens: 80, signal: request.signal,
      metadata: { usageCategory: 'safety', ...scope } },
  );
  let parsed: { risk?: unknown } = {};
  try { parsed = JSON.parse(response.content) as { risk?: unknown }; } catch { /* Record usage for invalid responses. */ }
  const risk = parsed && (parsed.risk === 'low' || parsed.risk === 'high' || parsed.risk === 'uncertain')
    ? parsed.risk : 'invalid';
  return {
    risk, tokens: response.usage.promptTokens + response.usage.completionTokens,
    inputTokens: response.usage.promptTokens, outputTokens: response.usage.completionTokens,
    cachedTokens: response.usage.cacheReadTokens ?? null, costUsd: response.costUsd ?? null,
  };
}

type Activity = NonNullable<PluginContextV3['platform']['activity']>;
export function createToolConfirmation(
  activity: Activity | undefined,
  getActivityId: () => Promise<string | undefined>,
  scope: { projectId: string; runId: string },
): ToolAuthorityServices['confirm'] {
  return async (request, assessment) => {
    const activityId = await getActivityId();
    if (!activity || !activityId) { return false; }
    const fingerprint = () => createHash('sha256').update(JSON.stringify([
      scope.projectId, scope.runId, request.name, request.input,
    ])).digest('hex');
    const digest = fingerprint();
    const expires = Date.now() + 60_000;
    const interaction = await activity.openInteraction({
      activityId, kind: 'choice', humanOnly: true, choices: ['approve', 'decline'],
      inputSchema: { type: 'string', enum: ['approve', 'decline'] },
      prompt: `Approve ${request.name}? Risk: ${assessment.risk}. Review the tool call in the conversation. Operation ${digest.slice(0, 12)}.`,
      expiresAt: new Date(expires).toISOString(), requestKey: randomUUID(),
    });
    while (Date.now() < expires && !request.signal?.aborted) {
      const receipt = (await activity.pullAnswers({ id: interaction.id })).records[0];
      if (receipt) {
        const approved = receipt.answer === 'approve' && fingerprint() === digest && Date.now() < expires;
        await activity.acknowledgeInteraction(interaction.id, approved ? 'acknowledged' : 'rejected', randomUUID());
        return approved;
      }
      await new Promise(resolve => setTimeout(resolve, 750));
    }
    return false;
  };
}
