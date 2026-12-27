import React, { useState, useRef, useEffect, useCallback } from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UICard,
  UIInputTextArea,
  UIButton,
  UIIcon,
  UITypographyText,
  UITypographyParagraph,
  UISpace,
  UISpaceCompact,
  UITag,
  UISpin,
  UIStatistic,
  UICheckbox,
  UISelect,
  UITooltip,
  UIMessage,
} from '@kb-labs/studio-ui-kit';
import { useDataSources } from '../../../providers/data-sources-provider';
import { usePrometheusMetrics, useIncidents } from '@kb-labs/studio-data-client';
import { UIMarkdownViewer } from '@kb-labs/studio-ui-kit';
import styles from './ai-insights-page.module.css';

interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  context?: string[];
  thinking?: boolean;
}

interface ContextConfig {
  includeMetrics: boolean;
  includeIncidents: boolean;
  includeHistory: boolean;
  timeRange: '1h' | '6h' | '24h' | '7d';
  plugins: string[];
}

const SUGGESTED_QUESTIONS = [
  { key: 'latency', fallback: 'Why is latency higher than usual?', category: 'Performance' },
  { key: 'optimize', fallback: 'Which plugin should I optimize first?', category: 'Optimization' },
  { key: 'anomalies', fallback: 'Are there any anomalies in the last 24 hours?', category: 'Anomalies' },
  { key: 'errors', fallback: 'What caused the recent error spike?', category: 'Errors' },
  { key: 'health', fallback: 'How is the system health compared to yesterday?', category: 'Health' },
  { key: 'resources', fallback: 'What are the most resource-intensive operations?', category: 'Resources' },
];

const TIME_RANGE_OPTIONS = [
  { value: '1h', fallback: 'Last 1 hour' },
  { value: '6h', fallback: 'Last 6 hours' },
  { value: '24h', fallback: 'Last 24 hours' },
  { value: '7d', fallback: 'Last 7 days' },
];

/**
 * AI Insights Page
 *
 * Full-featured chat interface for AI-powered system analysis.
 * Uses real metrics, incidents, and historical data as context for LLM.
 */
export function AIInsightsPage() {
  const { t } = useLocale();
  const sources = useDataSources();
  const { data: metrics, isLoading: metricsLoading } = usePrometheusMetrics(sources.observability);
  const { data: incidents } = useIncidents(sources.observability, { limit: 10 });

  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [showConfig, setShowConfig] = useState(false);
  const [contextConfig, setContextConfig] = useState<ContextConfig>({
    includeMetrics: true,
    includeIncidents: true,
    includeHistory: true,
    timeRange: '24h',
    plugins: [],
  });

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Auto-scroll to bottom when new messages arrive
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // Build context summary for display
  const contextSummary = React.useMemo(() => {
    if (!metrics) {return null;}

    const errorRate = metrics.requests?.total
      ? (((metrics.requests.clientErrors ?? 0) + (metrics.requests.serverErrors ?? 0)) / metrics.requests.total * 100)
      : 0;

    return {
      requests: metrics.requests?.total ?? 0,
      errorRate: errorRate.toFixed(2),
      p99Latency: metrics.latency?.p99?.toFixed(0) ?? t('dashboard.common.notAvailable', undefined, 'N/A'),
      pluginCount: metrics.perPlugin?.length ?? 0,
      incidentCount: incidents?.length ?? 0,
    };
  }, [metrics, incidents]);

  // Get available plugins for context filtering
  const availablePlugins = React.useMemo(() => {
    return metrics?.perPlugin?.map(p => p.pluginId) ?? [];
  }, [metrics]);

  // Generate AI response via backend API
  const generateResponse = useCallback(async (question: string): Promise<string> => {
    const response = await sources.observability.chatWithInsights(question, contextConfig);
    return response.answer;
  }, [sources.observability, contextConfig]);

  // Send message
  const handleSend = async () => {
    if (!input.trim() || isLoading) {return;}

    const userMessage: Message = {
      id: `user-${Date.now()}`,
      role: 'user',
      content: input.trim(),
      timestamp: Date.now(),
    };

    const loadingMessage: Message = {
      id: `assistant-${Date.now()}`,
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
      thinking: true,
      context: [
        contextConfig.includeMetrics ? 'metrics' : '',
        contextConfig.includeIncidents ? 'incidents' : '',
        contextConfig.includeHistory ? 'history' : '',
      ].filter(Boolean),
    };

    setMessages(prev => [...prev, userMessage, loadingMessage]);
    setInput('');
    setIsLoading(true);

    try {
      const response = await generateResponse(userMessage.content);

      setMessages(prev =>
        prev.map(m =>
          m.id === loadingMessage.id
            ? { ...m, content: response, thinking: false }
            : m
        )
      );
    } catch (_error) {
      setMessages(prev =>
        prev.map(m =>
          m.id === loadingMessage.id
            ? { ...m, content: t('dashboard.aiPage.errorMessage', undefined, 'Sorry, I encountered an error analyzing your request. Please try again.'), thinking: false }
            : m
        )
      );
    } finally {
      setIsLoading(false);
    }
  };

  // Copy message to clipboard
  const handleCopy = async (content: string, id: string) => {
    await navigator.clipboard.writeText(content);
    setCopiedId(id);
    UIMessage.success(t('dashboard.aiPage.copiedToClipboard', undefined, 'Copied to clipboard'));
    setTimeout(() => setCopiedId(null), 2000);
  };

  // Handle suggested question click
  const handleSuggestion = (question: string) => {
    setInput(question);
    inputRef.current?.focus();
  };

  // Clear conversation
  const handleClear = () => {
    setMessages([]);
  };

  return (
    <div className={styles.layout}>
      {/* Main Chat Panel */}
      <UICard
        className={styles.chatCard}
        styles={{ body: { flex: 1, display: 'flex', flexDirection: 'column', padding: 0, overflow: 'hidden' } }}
        title={
          <UISpace>
            <UIIcon name="bot" />
            <span>{t('dashboard.aiPage.title', undefined, 'AI Assistant')}</span>
            {metricsLoading && <UISpin size="small" />}
          </UISpace>
        }
        extra={
          <UISpace>
            <UITooltip title={t('dashboard.aiPage.clearConversation', undefined, 'Clear conversation')}>
              <UIButton icon={<UIIcon name="refresh" />} onClick={handleClear} disabled={messages.length === 0} />
            </UITooltip>
            <UITooltip title={t('dashboard.aiPage.configureContext', undefined, 'Configure context')}>
              <UIButton
                icon={<UIIcon name="settings" />}
                onClick={() => setShowConfig(!showConfig)}
                variant={showConfig ? 'primary' : 'default'}
              />
            </UITooltip>
          </UISpace>
        }
      >
        {/* Messages Area */}
        <div className={styles.messagesArea}>
          {messages.length === 0 ? (
            <div className={styles.emptyState}>
              <UIIcon name="bot" color="tertiary" className={styles.emptyIcon} />
              <UITypographyText type="secondary" className={styles.emptyDesc}>
                {t('dashboard.aiPage.emptyDescription', undefined, "Ask me anything about your system's performance, errors, or health. I'll analyze real-time metrics and provide actionable insights.")}
              </UITypographyText>

              <div className={styles.suggestionsBlock}>
                <UITypographyText strong className={styles.sectionHeading}>
                  <UIIcon name="lightbulb" /> {t('dashboard.aiPage.suggestedQuestions', undefined, 'Suggested questions:')}
                </UITypographyText>
                <UISpace wrap className={styles.suggestionsList}>
                  {SUGGESTED_QUESTIONS.map((q, i) => {
                    const text = t(`dashboard.aiPage.suggestions.${q.key}`, undefined, q.fallback);
                    return (
                      <UITag
                        key={i}
                        variant="info"
                        className={styles.suggestionTag}
                        onClick={() => handleSuggestion(text)}
                      >
                        {text}
                      </UITag>
                    );
                  })}
                </UISpace>
              </div>
            </div>
          ) : (
            <div className={styles.messagesList}>
              {messages.map(msg => (
                <div
                  key={msg.id}
                  className={msg.role === 'user' ? styles.messageRowUser : styles.messageRowAssistant}
                >
                  <div className={msg.role === 'user' ? styles.bubbleUser : styles.bubbleAssistant}>
                    <div className={styles.bubbleInner}>
                      {msg.role === 'assistant' && (
                        <UIIcon name="bot" color="accent" className={styles.bubbleIcon} />
                      )}
                      <div className={styles.bubbleBody}>
                        {msg.thinking ? (
                          <UISpace>
                            <UISpin size="small" />
                            <UITypographyText type="secondary">{t('dashboard.aiPage.analyzing', undefined, 'Analyzing...')}</UITypographyText>
                          </UISpace>
                        ) : msg.role === 'assistant' ? (
                          <UIMarkdownViewer content={msg.content} className="ai-insights-markdown" />
                        ) : (
                          <UITypographyParagraph className={styles.userText}>
                            {msg.content}
                          </UITypographyParagraph>
                        )}
                        {msg.context && msg.context.length > 0 && (
                          <div className={styles.contextRow}>
                            {msg.context.map(c => (
                              <UITag key={c} color="default" className={styles.contextTag}>
                                {t(`dashboard.aiPage.contextChips.${c}`, undefined, c)}
                              </UITag>
                            ))}
                          </div>
                        )}
                      </div>
                      {msg.role === 'user' && <UIIcon name="user" className={styles.bubbleIcon} />}
                    </div>
                    {msg.role === 'assistant' && !msg.thinking && (
                      <div className={styles.copyRow}>
                        <UIButton
                          variant="text"
                          size="small"
                          icon={copiedId === msg.id ? <UIIcon name="check" /> : <UIIcon name="copy" />}
                          onClick={() => handleCopy(msg.content, msg.id)}
                          className={styles.copyButton}
                        >
                          {copiedId === msg.id ? t('dashboard.common.copied', undefined, 'Copied') : t('dashboard.common.copy', undefined, 'Copy')}
                        </UIButton>
                      </div>
                    )}
                  </div>
                </div>
              ))}
              <div ref={messagesEndRef} />
            </div>
          )}
        </div>

        {/* Input Area */}
        <div className={styles.inputArea}>
          <UISpaceCompact className={styles.fullWidth}>
            <UIInputTextArea
              ref={inputRef}
              value={input}
              onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setInput(e.target.value)}
              placeholder={t('dashboard.aiPage.placeholder', undefined, 'Ask about your system...')}
              autoSize={{ minRows: 1, maxRows: 4 }}
              onPressEnter={(e: React.KeyboardEvent<HTMLTextAreaElement>) => {
                if (!e.shiftKey) {
                  e.preventDefault();
                  handleSend();
                }
              }}
              className={styles.flexOne}
            />
            <UIButton
              variant="primary"
              icon={<UIIcon name="arrow-up" />}
              onClick={handleSend}
              loading={isLoading}
              disabled={!input.trim()}
            >
              {t('dashboard.aiPage.send', undefined, 'Send')}
            </UIButton>
          </UISpaceCompact>
          <UITypographyText type="secondary" className={styles.inputHint}>
            {t('dashboard.aiPage.inputHint', undefined, 'Press Enter to send, Shift+Enter for new line')}
          </UITypographyText>
        </div>
      </UICard>

      {/* Context Panel */}
      <UICard
        title={t('dashboard.aiPage.contextTitle', undefined, 'Context')}
        className={styles.contextPanel}
        styles={{ body: { padding: 16 } }}
      >
        {/* System Summary */}
        {contextSummary && (
          <div className={styles.panelSection}>
            <UITypographyText strong className={styles.sectionHeading}>{t('dashboard.aiPage.systemSummary', undefined, 'System Summary')}</UITypographyText>
            <div className={styles.statsGrid}>
              <UIStatistic title={t('dashboard.common.requests', undefined, 'Requests')} value={contextSummary.requests} valueStyle={{ fontSize: 18 }} />
              <UIStatistic
                title={t('dashboard.common.errorRate', undefined, 'Error Rate')}
                value={contextSummary.errorRate}
                suffix="%"
                valueStyle={{
                  fontSize: 18,
                  color: parseFloat(contextSummary.errorRate) > 5 ? 'var(--error-text)' : parseFloat(contextSummary.errorRate) > 1 ? 'var(--warning-text)' : 'var(--text-primary)',
                }}
              />
              <UIStatistic title={t('dashboard.aiPage.p99Latency', undefined, 'P99 Latency')} value={contextSummary.p99Latency} suffix={t('dashboard.common.ms', undefined, 'ms')} valueStyle={{ fontSize: 18 }} />
              <UIStatistic title={t('dashboard.aiPage.incidents', undefined, 'Incidents')} value={contextSummary.incidentCount} valueStyle={{ fontSize: 18 }} />
            </div>
          </div>
        )}

        {/* Recent Incidents */}
        {incidents && incidents.length > 0 && (
          <div className={styles.panelSection}>
            <UITypographyText strong className={styles.sectionHeading}>{t('dashboard.aiPage.recentIncidents', undefined, 'Recent Incidents')}</UITypographyText>
            <div className={styles.incidentList}>
              {incidents.slice(0, 5).map(incident => (
                <div
                  key={incident.id}
                  className={`${styles.incidentCard} ${
                    incident.severity === 'critical'
                      ? styles.incidentCritical
                      : incident.severity === 'warning'
                        ? styles.incidentWarning
                        : ''
                  }`}
                >
                  <UITypographyText className={styles.incidentTitle}>{incident.title}</UITypographyText>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Context Configuration */}
        {showConfig && (
          <div className={styles.configSection}>
            <UITypographyText strong className={styles.sectionHeading}>{t('dashboard.aiPage.contextSettings', undefined, 'Context Settings')}</UITypographyText>

            <div className={styles.configList}>
              <UICheckbox
                checked={contextConfig.includeMetrics}
                onChange={(checked) => setContextConfig(prev => ({ ...prev, includeMetrics: checked }))}
              >
                {t('dashboard.aiPage.includeMetrics', undefined, 'Include current metrics')}
              </UICheckbox>
              <UICheckbox
                checked={contextConfig.includeIncidents}
                onChange={(checked) => setContextConfig(prev => ({ ...prev, includeIncidents: checked }))}
              >
                {t('dashboard.aiPage.includeIncidents', undefined, 'Include incidents')}
              </UICheckbox>
              <UICheckbox
                checked={contextConfig.includeHistory}
                onChange={(checked) => setContextConfig(prev => ({ ...prev, includeHistory: checked }))}
              >
                {t('dashboard.aiPage.includeHistory', undefined, 'Include historical trends')}
              </UICheckbox>

              <div>
                <UITypographyText type="secondary" className={styles.fieldLabel}>
                  {t('dashboard.aiPage.timeRange', undefined, 'Time Range')}
                </UITypographyText>
                <UISelect
                  value={contextConfig.timeRange}
                  onChange={value => setContextConfig(prev => ({ ...prev, timeRange: value as ContextConfig['timeRange'] }))}
                  options={TIME_RANGE_OPTIONS.map(option => ({
                    value: option.value,
                    label: t(`dashboard.aiPage.timeRanges.${option.value}`, undefined, option.fallback),
                  }))}
                  className={styles.fullWidth}
                  size="small"
                />
              </div>

              {availablePlugins.length > 0 && (
                <div>
                  <UITypographyText type="secondary" className={styles.fieldLabel}>
                    {t('dashboard.aiPage.focusPlugins', undefined, 'Focus on plugins')}
                  </UITypographyText>
                  <UISelect
                    mode="multiple"
                    value={contextConfig.plugins}
                    onChange={value => setContextConfig(prev => ({ ...prev, plugins: value as string[] }))}
                    options={availablePlugins.map(p => ({ value: p, label: p }))}
                    className={styles.fullWidth}
                    size="small"
                    placeholder={t('dashboard.aiPage.allPlugins', undefined, 'All plugins')}
                    maxTagCount={2}
                  />
                </div>
              )}
            </div>
          </div>
        )}

        {/* Suggested Questions */}
        <div className={styles.quickQuestions}>
          <UITypographyText strong className={styles.sectionHeading}>
            <UIIcon name="lightbulb" /> {t('dashboard.aiPage.quickQuestions', undefined, 'Quick Questions')}
          </UITypographyText>
          <div className={styles.quickQuestionsList}>
            {SUGGESTED_QUESTIONS.slice(0, 4).map((q, i) => {
              const text = t(`dashboard.aiPage.suggestions.${q.key}`, undefined, q.fallback);
              return (
                <UIButton
                  key={i}
                  variant="text"
                  size="small"
                  className={styles.quickQuestionBtn}
                  onClick={() => handleSuggestion(text)}
                >
                  <UITypographyText ellipsis className={styles.quickQuestionText}>{text}</UITypographyText>
                </UIButton>
              );
            })}
          </div>
        </div>
      </UICard>

      {/* Custom styles for markdown in chat context */}
      <style>{`
        .ai-insights-markdown {
          padding: 0;
          background: transparent;
          border-radius: 0;
        }
        .ai-insights-markdown p {
          margin: 0 0 8px 0;
        }
        .ai-insights-markdown p:last-child {
          margin-bottom: 0;
        }
        .ai-insights-markdown h1,
        .ai-insights-markdown h2,
        .ai-insights-markdown h3 {
          margin-top: 12px;
          margin-bottom: 8px;
          font-size: 1em;
          font-weight: 600;
          border: none;
          padding: 0;
        }
        .ai-insights-markdown h1 {
          font-size: 1.1em;
        }
        .ai-insights-markdown ul,
        .ai-insights-markdown ol {
          margin: 8px 0;
          padding-left: 20px;
        }
        .ai-insights-markdown li {
          margin: 2px 0;
        }
        .ai-insights-markdown code {
          background: rgba(0, 0, 0, 0.06);
          padding: 1px 4px;
          border-radius: 3px;
          font-size: 0.85em;
        }
        .ai-insights-markdown pre {
          background: rgba(0, 0, 0, 0.04);
          padding: 8px 12px;
          border-radius: 6px;
          margin: 8px 0;
        }
        .ai-insights-markdown pre code {
          background: none;
          padding: 0;
        }
        .ai-insights-markdown table {
          margin: 8px 0;
          font-size: 0.9em;
        }
        .ai-insights-markdown th,
        .ai-insights-markdown td {
          padding: 4px 8px;
        }
        .ai-insights-markdown blockquote {
          margin: 8px 0;
          padding-left: 12px;
          border-left-width: 3px;
        }
      `}</style>
    </div>
  );
}
