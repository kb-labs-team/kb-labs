import React, { useState, useRef, useEffect } from 'react';
import { useFormatters, useLocale } from '@kb-labs/studio-hooks';
import { UIButton, UIIcon, UITypographyText, UITypographyParagraph, UITitle, UIAvatar, UISpin, UITag, UICard, UIInputTextArea } from '@kb-labs/studio-ui-kit';
import { useDataSources } from '../../../providers/data-sources-provider';
import { usePrometheusMetrics, useAdaptersLLMUsage } from '@kb-labs/studio-data-client';

interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  context?: string[];
}

interface SuggestedQuestion {
  text: string;
  category: 'cost' | 'performance' | 'health' | 'optimization';
}

const SUGGESTED_QUESTIONS: { key: string; fallback: string; category: SuggestedQuestion['category'] }[] = [
  { key: 'cost', fallback: 'Why is LLM cost higher than usual?', category: 'cost' },
  { key: 'latency', fallback: "What's causing latency spikes?", category: 'performance' },
  { key: 'health', fallback: 'Is the system healthy?', category: 'health' },
  { key: 'optimize', fallback: 'How can I reduce API costs?', category: 'optimization' },
  { key: 'endpoints', fallback: 'Which endpoints are slowest?', category: 'performance' },
  { key: 'anomalies', fallback: 'Are there any anomalies?', category: 'health' },
];

type TranslateFn = (key: string, params?: Record<string, string | number>, fallback?: string) => string;

// Mock AI response generator based on context
const generateMockResponse = (
  question: string,
  context: {
    totalRequests: number;
    errorRate: number;
    avgLatency: number;
    totalCost: number;
    topModel: string;
  },
  t: TranslateFn,
  formatNumber: (value: number) => string,
): { content: string; contextUsed: string[] } => {
  const q = question.toLowerCase();

  if (q.includes('cost') || q.includes('expensive') || q.includes('spending') || q.includes('расход') || q.includes('стоим')) {
    const costPerThousand = (context.totalRequests > 0 ? (context.totalCost / context.totalRequests) * 1000 : 0).toFixed(4);
    return {
      content: t(
        'dashboard.aiWidget.mock.cost',
        { totalCost: context.totalCost.toFixed(2), topModel: context.topModel, costPerThousand },
        `Based on your current metrics, total costs are **$${context.totalCost.toFixed(2)}** today.\n\n**Key findings:**\n- Your most expensive model is **${context.topModel}** accounting for ~65% of costs\n- Cost per 1K requests: $${costPerThousand}\n\n**Recommendations:**\n1. Consider using a smaller model for simple queries\n2. Implement response caching for repeated questions\n3. Batch similar requests to reduce API overhead`,
      ),
      contextUsed: [
        t('dashboard.aiWidget.contextLabels.llmUsage', undefined, 'LLM Usage'),
        t('dashboard.aiWidget.contextLabels.costAttribution', undefined, 'Cost Attribution'),
      ],
    };
  }

  if (q.includes('latency') || q.includes('slow') || q.includes('performance') || q.includes('задерж') || q.includes('медлен')) {
    const thresholdNote = context.avgLatency > 200
      ? t('dashboard.aiWidget.mock.latencyHigh', undefined, '⚠️ Latency is above recommended threshold (200ms)')
      : t('dashboard.aiWidget.mock.latencyOk', undefined, '✅ Latency is within acceptable range');
    return {
      content: t(
        'dashboard.aiWidget.mock.latency',
        { avgLatency: context.avgLatency.toFixed(0), p95Latency: (context.avgLatency * 1.5).toFixed(0), thresholdNote },
        `Current average latency is **${context.avgLatency.toFixed(0)}ms**.\n\n**Analysis:**\n- P95 latency is approximately ${(context.avgLatency * 1.5).toFixed(0)}ms\n- ${thresholdNote}\n\n**Potential causes:**\n1. LLM API response times (external dependency)\n2. Database query complexity\n3. Network latency to vector store\n\n**Suggestions:**\n- Enable response streaming for large outputs\n- Implement request timeouts at 5s\n- Consider caching frequent queries`,
      ),
      contextUsed: [
        t('dashboard.aiWidget.contextLabels.prometheusMetrics', undefined, 'Prometheus Metrics'),
        t('dashboard.aiWidget.contextLabels.performanceData', undefined, 'Performance Data'),
      ],
    };
  }

  if (q.includes('health') || q.includes('status') || q.includes('ok') || q.includes('состоян') || q.includes('нормальн')) {
    const healthStatus = context.errorRate < 1 ? 'healthy' : context.errorRate < 5 ? 'degraded' : 'critical';
    const llmStatus = context.avgLatency < 300
      ? t('dashboard.aiWidget.mock.llmHealthy', undefined, '✅ Healthy')
      : t('dashboard.aiWidget.mock.llmSlow', undefined, '⚠️ Slow');
    return {
      content: t(
        'dashboard.aiWidget.mock.health',
        {
          status: t(`dashboard.status.${healthStatus}`, undefined, healthStatus).toUpperCase(),
          errorRate: context.errorRate.toFixed(2),
          errorIndicator: context.errorRate < 1 ? '✅' : '⚠️',
          totalRequests: formatNumber(context.totalRequests),
          uptime: (100 - context.errorRate).toFixed(2),
          llmStatus,
        },
        `System status: **${healthStatus.toUpperCase()}**\n\n**Current metrics:**\n- Error rate: ${context.errorRate.toFixed(2)}% ${context.errorRate < 1 ? '✅' : '⚠️'}\n- Total requests: ${formatNumber(context.totalRequests)}\n- Uptime: ${(100 - context.errorRate).toFixed(2)}%\n\n**Health breakdown:**\n- API Gateway: ✅ Healthy\n- LLM Adapter: ${llmStatus}\n- Cache Layer: ✅ Healthy\n- Vector Store: ✅ Healthy`,
      ),
      contextUsed: [
        t('dashboard.aiWidget.contextLabels.systemHealth', undefined, 'System Health'),
        t('dashboard.aiWidget.contextLabels.errorRates', undefined, 'Error Rates'),
      ],
    };
  }

  if (q.includes('reduce') || q.includes('optimize') || q.includes('improve') || q.includes('сниз') || q.includes('оптимиз')) {
    return {
      content: t(
        'dashboard.aiWidget.mock.optimize',
        { savings: (context.totalCost * 0.3).toFixed(2) },
        `Here are optimization recommendations based on your usage:\n\n**Cost Optimization:**\n1. Switch to gpt-3.5-turbo for classification tasks (-40% cost)\n2. Implement semantic caching for similar queries (-25% requests)\n3. Use shorter system prompts (-15% tokens)\n\n**Performance Optimization:**\n1. Enable connection pooling for DB queries\n2. Implement request batching for embeddings\n3. Add Redis caching for hot paths\n\n**Estimated savings:** $${(context.totalCost * 0.3).toFixed(2)}/day with these changes`,
      ),
      contextUsed: [
        t('dashboard.aiWidget.contextLabels.usagePatterns', undefined, 'Usage Patterns'),
        t('dashboard.aiWidget.contextLabels.costAnalysis', undefined, 'Cost Analysis'),
      ],
    };
  }

  // Default response
  return {
    content: t(
      'dashboard.aiWidget.mock.default',
      {
        totalRequests: formatNumber(context.totalRequests),
        errorRate: context.errorRate.toFixed(2),
        avgLatency: context.avgLatency.toFixed(0),
        totalCost: context.totalCost.toFixed(2),
      },
      `Based on your dashboard data:\n\n- **Total Requests:** ${formatNumber(context.totalRequests)}\n- **Error Rate:** ${context.errorRate.toFixed(2)}%\n- **Avg Latency:** ${context.avgLatency.toFixed(0)}ms\n- **Total Cost:** $${context.totalCost.toFixed(2)}\n\nIs there something specific you'd like me to analyze? Try asking about:\n- Cost breakdown and optimization\n- Performance and latency issues\n- System health status\n- Specific endpoint analysis`,
    ),
    contextUsed: [t('dashboard.aiWidget.contextLabels.generalMetrics', undefined, 'General Metrics')],
  };
};

export function AIInsightsWidget() {
  const { t } = useLocale();
  const { formatNumber } = useFormatters();
  const sources = useDataSources();
  const metrics = usePrometheusMetrics(sources.observability);
  const llmUsage = useAdaptersLLMUsage(sources.adapters);

  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [isTyping, setIsTyping] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to bottom
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // Build context from real data
  const buildContext = () => ({
    totalRequests: metrics.data?.requests?.total ?? 0,
    errorRate: metrics.data?.requests?.total
      ? ((metrics.data.requests.clientErrors + metrics.data.requests.serverErrors) / metrics.data.requests.total) * 100
      : 0,
    avgLatency: (metrics.data?.perPlugin?.reduce((sum, p) => sum + (p.latency?.average ?? 0), 0) ?? 0) /
      (metrics.data?.perPlugin?.length || 1),
    totalCost: llmUsage.data?.totalCost ?? 0,
    topModel: Object.entries(llmUsage.data?.byModel ?? {})
      .sort(([, a], [, b]) => (b.cost ?? 0) - (a.cost ?? 0))[0]?.[0] ?? 'gpt-4',
  });

  const sendMessage = async (text: string) => {
    if (!text.trim()) {return;}

    const userMessage: Message = {
      id: `user-${Date.now()}`,
      role: 'user',
      content: text,
      timestamp: Date.now(),
    };

    setMessages(prev => [...prev, userMessage]);
    setInput('');
    setIsTyping(true);

    // Simulate AI thinking delay
    await new Promise<void>(resolve => { setTimeout(resolve, 1000 + Math.random() * 1000); });

    const context = buildContext();
    const { content, contextUsed } = generateMockResponse(text, context, t, formatNumber);

    const assistantMessage: Message = {
      id: `assistant-${Date.now()}`,
      role: 'assistant',
      content,
      timestamp: Date.now(),
      context: contextUsed,
    };

    setMessages(prev => [...prev, assistantMessage]);
    setIsTyping(false);
  };

  const copyToClipboard = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const getCategoryColor = (category: string) => {
    switch (category) {
      case 'cost': return 'gold';
      case 'performance': return 'blue';
      case 'health': return 'green';
      case 'optimization': return 'purple';
      default: return 'default';
    }
  };

  return (
    <UICard
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span>{t('dashboard.aiWidget.title', undefined, 'AI Insights')}</span>
          <UITag variant="info">{t('dashboard.aiWidget.beta', undefined, 'Beta')}</UITag>
        </div>
      }
      style={{ height: '100%' }}
      styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', height: 450 } }}
    >
      {/* Messages Area */}
      <div style={{
        flex: 1,
        overflowY: 'auto',
        padding: 16,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}>
        {messages.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '40px 20px' }}>
            <UIIcon name="lightbulb" style={{ fontSize: 48, color: 'var(--border-primary)', marginBottom: 16 }} />
            <UITitle level={5}>{t('dashboard.aiWidget.emptyTitle', undefined, 'Ask me anything about your system')}</UITitle>
            <UITypographyParagraph type="secondary" style={{ fontSize: 13 }}>
              {t('dashboard.aiWidget.emptyDescription', undefined, 'I can analyze costs, performance, health metrics, and suggest optimizations.')}
            </UITypographyParagraph>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'center', marginTop: 16 }}>
              {SUGGESTED_QUESTIONS.slice(0, 4).map((q, i) => {
                const text = t(`dashboard.aiWidget.suggestions.${q.key}`, undefined, q.fallback);
                return (
                  <UITag
                    key={i}
                    color={getCategoryColor(q.category)}
                    style={{ cursor: 'pointer', padding: '4px 12px' }}
                    onClick={() => sendMessage(text)}
                  >
                    {text}
                  </UITag>
                );
              })}
            </div>
          </div>
        ) : (
          messages.map(msg => (
            <div
              key={msg.id}
              style={{
                display: 'flex',
                gap: 12,
                flexDirection: msg.role === 'user' ? 'row-reverse' : 'row',
              }}
            >
              <UIAvatar
                size={32}
                icon={msg.role === 'user' ? <UIIcon name="user" /> : <UIIcon name="bot" />}
                style={{
                  backgroundColor: msg.role === 'user' ? 'var(--info)' : 'var(--link)',
                  flexShrink: 0,
                }}
              />
              <div style={{
                maxWidth: '80%',
                padding: '10px 14px',
                borderRadius: 12,
                backgroundColor: msg.role === 'user' ? 'var(--info)' : 'var(--bg-tertiary)',
                color: msg.role === 'user' ? 'var(--text-inverse)' : 'var(--text-primary)',
              }}>
                <div style={{ whiteSpace: 'pre-wrap', fontSize: 13, lineHeight: 1.6 }}>
                  {msg.content.split('**').map((part, i) =>
                    i % 2 === 1 ? <strong key={i}>{part}</strong> : part
                  )}
                </div>
                {msg.context && msg.context.length > 0 && (
                  <div style={{ marginTop: 8, display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    {msg.context.map((ctx, i) => (
                      <UITag key={i} style={{ fontSize: 10, margin: 0 }}>{ctx}</UITag>
                    ))}
                  </div>
                )}
                {msg.role === 'assistant' && (
                  <UIButton
                    variant="text"
                    size="small"
                    icon={copiedId === msg.id ? <UIIcon name="check" /> : <UIIcon name="copy" />}
                    style={{ marginTop: 4, padding: '0 4px', height: 20 }}
                    onClick={() => copyToClipboard(msg.content, msg.id)}
                  />
                )}
              </div>
            </div>
          ))
        )}

        {isTyping && (
          <div style={{ display: 'flex', gap: 12 }}>
            <UIAvatar size={32} icon={<UIIcon name="bot" />} style={{ backgroundColor: 'var(--link)' }} />
            <div style={{
              padding: '10px 14px',
              borderRadius: 12,
              backgroundColor: 'var(--bg-tertiary)',
            }}>
              <UISpin size="small" /> <UITypographyText type="secondary" style={{ marginLeft: 8 }}>{t('dashboard.aiWidget.analyzing', undefined, 'Analyzing...')}</UITypographyText>
            </div>
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Input Area */}
      <div style={{
        padding: 12,
        borderTop: '1px solid var(--border-primary)',
        display: 'flex',
        gap: 8,
      }}>
        <UIInputTextArea
          value={input}
          onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setInput(e.target.value)}
          placeholder={t('dashboard.aiWidget.placeholder', undefined, 'Ask about costs, performance, health...')}
          autoSize={{ minRows: 1, maxRows: 3 }}
          onPressEnter={(e: React.KeyboardEvent<HTMLTextAreaElement>) => {
            if (!e.shiftKey) {
              e.preventDefault();
              sendMessage(input);
            }
          }}
          style={{ flex: 1 }}
        />
        <UIButton
          variant="primary"
          icon={<UIIcon name="arrow-up" />}
          onClick={() => sendMessage(input)}
          disabled={!input.trim() || isTyping}
        />
      </div>
    </UICard>
  );
}
