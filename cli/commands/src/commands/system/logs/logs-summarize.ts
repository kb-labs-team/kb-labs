/**
 * logs summarize — AI-powered log analysis.
 * Agent-first: ask a natural-language question about logs.
 */

import { defineSystemCommand, throwSystemCommandError, type CommandResult } from '@kb-labs/shared-command-kit';
import { generateExamples } from '../../../utils/generate-examples';
import { platform } from '@kb-labs/core-runtime';
import { parseRelativeTime, computeLogStats } from './logs-utils';
import {
  QuotaGovernanceEngine,
  computeHardInputCeilingFemto,
  resolveLlmFemtoRates,
  type BillingContext,
  type LogQuery,
  type LogRecord,
  type LogLevel,
} from '@kb-labs/core-platform';
import type { IDocumentDatabase, IKVStore } from '@kb-labs/core-platform/adapters';

type LogSummarizeResult = CommandResult & {
  question?: string;
  summary?: string | null;
  llmUsed?: boolean;
  stats?: {
    total: number;
    errors: number;
    warnings: number;
    sources: string[];
    topErrors: { message: string; count: number; source: string }[];
  };
};

type Flags = {
  from: { type: 'string'; description?: string };
  to: { type: 'string'; description?: string };
  level: { type: 'string'; description?: string };
  source: { type: 'string'; description?: string };
  json: { type: 'boolean'; description?: string };
};

/**
 * Build LLM prompt for log summarization (matches REST API pattern).
 */
function buildPrompt(question: string, logs: LogRecord[], stats: ReturnType<typeof computeLogStats>): string {
  let prompt = `You are analyzing application logs. User question: "${question}"\n\n`;

  prompt += `Statistics:\n`;
  prompt += `Total logs: ${stats.total}\n`;
  prompt += `Errors: ${stats.errors}\n`;
  prompt += `Warnings: ${stats.warnings}\n`;
  prompt += `Sources: ${stats.sources.join(', ')}\n`;

  if (stats.topErrors.length > 0) {
    prompt += `\nTop Errors:\n`;
    for (const [idx, err] of stats.topErrors.slice(0, 5).entries()) {
      prompt += `${idx + 1}. "${err.message}" (${err.count} occurrences) [${err.source}]\n`;
    }
  }

  // Add recent log entries (limit to 100)
  const recent = logs.slice(-100);
  prompt += `\nLog Entries (${recent.length} most recent):\n`;
  for (const log of recent) {
    const time = new Date(log.timestamp).toISOString();
    const msg = typeof log.message === 'string' ? log.message : JSON.stringify(log.message);
    prompt += `[${time}] ${log.level.toUpperCase()} [${log.source}]: ${msg}\n`;

    if (log.fields.err && (log.fields.err as { stack?: string }).stack) {
      const stack = String((log.fields.err as { stack?: string }).stack).split('\n').slice(0, 3).join('\n  ');
      prompt += `  stack: ${stack}\n`;
    }
  }

  prompt += `\nInstructions:\n`;
  prompt += `Provide a clear, concise summary answering the user's question. Focus on:\n`;
  prompt += `1. What happened (timeline of events)\n`;
  prompt += `2. Root causes if errors are present\n`;
  prompt += `3. Patterns or trends\n`;
  prompt += `4. Actionable recommendations if applicable\n`;
  prompt += `Keep under 300 words. Plain text, no markdown.\n`;

  return prompt;
}

/**
 * Generate fallback summary without LLM.
 */
function fallbackSummary(stats: ReturnType<typeof computeLogStats>): string {
  let summary = `Log Summary (statistical, LLM unavailable)\n\n`;
  summary += `Total: ${stats.total} logs (${stats.errors} errors, ${stats.warnings} warnings)\n`;

  if (stats.sources.length > 0) {
    summary += `\nBy Source:\n`;
    for (const [source, breakdown] of Object.entries(stats.bySource)) {
      summary += `  ${source}: ${breakdown.errors} errors, ${breakdown.warnings} warnings\n`;
    }
  }

  if (stats.topErrors.length > 0) {
    summary += `\nTop Errors:\n`;
    for (const [idx, err] of stats.topErrors.slice(0, 5).entries()) {
      summary += `  ${idx + 1}. "${err.message}" (${err.count}x) [${err.source}]\n`;
    }
  }

  return summary;
}

export const logsSummarize = defineSystemCommand<Flags, LogSummarizeResult>({
  name: 'summarize',
  scope: 'platform',
  jsonTest: { noSafeValidPath: "This command may invoke a model service to summarize logs." },
  description: 'AI-powered log analysis — ask a question about your logs',
  category: 'logs',
  examples: generateExamples('logs summarize', 'kb', [
    { flags: { json: true }, description: '"What errors happened in the last hour?"' },
    { flags: { from: '"30m"', source: 'rest' }, description: '"Why is the REST API failing?"' },
  ]),
  flags: {
    from: { type: 'string', description: 'Start time (default: "1h"). Relative: 1h, 30m, 2d' },
    to: { type: 'string', description: 'End time' },
    level: { type: 'string', description: 'Filter by level' },
    source: { type: 'string', description: 'Filter by source' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(_ctx, argv, flags) {
    const reader = platform.logs;
    if (!reader) {
      throwSystemCommandError('Log reader not available. Ensure platform is initialized.', "Run `kb logs summarize --help` to review valid inputs and recovery steps, then retry.");
    }

    const question = argv[0] || 'What happened recently? Summarize errors and notable events.';

    const fromTs = flags.from ? parseRelativeTime(flags.from) : Date.now() - 3_600_000;
    const query: LogQuery = { from: fromTs };
    if (flags.to) {query.to = parseRelativeTime(flags.to);}
    if (flags.level) {query.level = flags.level as LogLevel;}
    if (flags.source) {query.source = flags.source;}

    const result = await reader.query(query, { limit: 1000, sortOrder: 'desc' });
    const stats = computeLogStats(result.logs);

    // Try AI summarization
    let aiSummary: string | null = null;
    let llmUsed = false;

    if (platform.llm) {
      try {
        const prompt = buildPrompt(question, result.logs, stats);
        const systemPrompt = 'You are a technical log analysis assistant. Provide clear, actionable insights based on application logs.';
        const platformView = platform as { documentDatabase?: IDocumentDatabase; kvStore?: IKVStore; logger?: typeof platform.logger };
        const quotaEngine = platformView.documentDatabase
          ? new QuotaGovernanceEngine({
              docs: platformView.documentDatabase,
              kv: platformView.kvStore,
              logger: platformView.logger,
              volatileKv: !platformView.kvStore,
            })
          : undefined;
        let response;
        if (quotaEngine) {
          const opId = `cli-logs-summarize-${Date.now()}`;
          const billing: BillingContext = {
            installationId: process.env.KB_INSTALLATION_ID ?? 'default',
            mode: 'local',
            tenantId: 'local',
            projectId: '_org',
            subjectKind: 'service',
            subjectId: 'cli',
            credentialKind: 'cli-local',
            credentialId: 'cli-local',
            executingPluginId: 'cli-commands',
            executionId: opId,
            operationId: opId,
            fundingClass: 'platform_system',
            settlementOwner: true,
          };
          const serialized = JSON.stringify({ prompt, systemPrompt });
          const inputBound = Math.max(1, Buffer.byteLength(serialized, 'utf8'));
          const model =
            'model' in platform.llm && typeof (platform.llm as { model?: unknown }).model === 'string'
              ? (platform.llm as { model?: string }).model
              : undefined;
          const rates = resolveLlmFemtoRates(model);
          const costHold = rates.isPriced
            ? computeHardInputCeilingFemto({
                model: model ?? 'unknown',
                rates: {
                  uncachedInputFemtoPerToken: rates.uncachedInputFemtoPerToken,
                  visibleOutputFemtoPerToken: rates.visibleOutputFemtoPerToken,
                  ...(rates.cacheReadFemtoPerToken !== undefined
                    ? { cacheReadFemtoPerToken: rates.cacheReadFemtoPerToken }
                    : {}),
                },
                canonicalSerializedRequest: serialized,
                messageCount: 1,
                pinnedMaxTokens: 1000,
              }).totalCeilingFemto
            : 0n;
          const admitted = await quotaEngine.admitAndReserve({
            billing,
            resource: 'llm',
            metric: 'ai.cost_nano_usd',
            requestedHoldFemto: costHold,
            pricingRevision: 'cli-v1',
            model,
            isPriced: rates.isPriced,
            ...(!rates.isPriced ? { fallbackHoldTokens: inputBound + 64 * 2 + 1000 } : {}),
          });
          const res = admitted.reservation;
          if (res) {
            const dispatched = await quotaEngine.authorizeDispatchAttempt({
              reservationId: res.reservationId,
              expectedOwnerEpoch: res.ownerEpoch,
              expectedAttemptEpoch: res.activeAttemptEpoch,
            });
            try {
              response = await platform.llm.complete(prompt, {
                temperature: 0.7,
                maxTokens: 1000,
                systemPrompt,
              });
              const promptTok = Math.max(0, response.usage?.promptTokens ?? 0);
              const completionTok = Math.max(0, response.usage?.completionTokens ?? 0);
              const totalTok = BigInt(promptTok + completionTok);
              const fallbackRate = admitted.fallbackFemtoPerToken;
              const settledFemto = rates.isPriced
                ? BigInt(promptTok) * rates.uncachedInputFemtoPerToken +
                  BigInt(completionTok) * rates.visibleOutputFemtoPerToken
                : fallbackRate !== undefined && fallbackRate > 0n
                  ? totalTok > 0n
                    ? totalTok * fallbackRate
                    : BigInt(dispatched.requestedHoldFemto)
                  : 0n;
              try {
                await quotaEngine.settleReservation({
                  reservationId: dispatched.reservationId,
                  expectedState: 'dispatched',
                  expectedOwnerEpoch: dispatched.ownerEpoch,
                  expectedAttemptEpoch: dispatched.activeAttemptEpoch,
                  settledFemto,
                  ...(!rates.isPriced && fallbackRate !== undefined && fallbackRate > 0n
                    ? { usageStatus: 'finalized_conservative_ceiling' as const }
                    : {}),
                });
              } catch {
                await quotaEngine
                  .markPendingReconciliation(
                    dispatched.reservationId,
                    dispatched.activeAttemptEpoch,
                    'cli_logs_summarize_settle_failed',
                  )
                  .catch(() => {});
              }
            } catch (err) {
              await quotaEngine.markPendingReconciliation(
                dispatched.reservationId,
                dispatched.activeAttemptEpoch,
                'cli_logs_summarize_failed',
              );
              throw err;
            }
          } else {
            response = await platform.llm.complete(prompt, {
              temperature: 0.7,
              maxTokens: 1000,
              systemPrompt,
            });
          }
        } else {
          response = await platform.llm.complete(prompt, {
            temperature: 0.7,
            maxTokens: 1000,
            systemPrompt,
          });
        }
        aiSummary = response.content.trim();
        llmUsed = true;
      } catch {
        // Graceful fallback
        aiSummary = fallbackSummary(stats);
      }
    } else {
      aiSummary = fallbackSummary(stats);
    }

    return {

      question,
      summary: aiSummary,
      llmUsed,
      stats: {
        total: stats.total,
        errors: stats.errors,
        warnings: stats.warnings,
        sources: stats.sources,
        topErrors: stats.topErrors,
      },
    };
  },
  formatter(result, ctx, flags) {
    ctx.ui.write(`Question: ${result.question}\n`);
    ctx.ui.write(`${result.llmUsed ? '(AI-powered)' : '(Statistical fallback)'}\n\n`);
    ctx.ui.write((result.summary ?? '') + '\n');
  },
});
