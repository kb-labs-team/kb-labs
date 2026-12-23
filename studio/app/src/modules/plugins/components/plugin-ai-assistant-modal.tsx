import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { UIModal, UIInputTextArea, UIButton, UIMarkdownViewer, UIAlert } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import type { PluginAskResponse } from '@kb-labs/studio-data-client';
import styles from './plugin-ai-assistant-modal.module.css';

interface PluginAIAssistantModalProps {
  open: boolean;
  onClose: () => void;
  pluginId: string;
  pluginName: string;
  onAsk: (question: string) => Promise<PluginAskResponse>;
}

interface QAItem {
  question: string;
  answer: string;
  timestamp: Date;
  usage: PluginAskResponse['usage'];
}

const QUESTION_TEMPLATES = [
  { labelKey: 'plugins.ai.tplOverviewLabel', labelFallback: 'Overview', valueKey: 'plugins.ai.tplOverviewValue', valueFallback: 'What does this plugin do? Explain its main features and use cases.' },
  { labelKey: 'plugins.ai.tplPermissionsLabel', labelFallback: 'Permissions', valueKey: 'plugins.ai.tplPermissionsValue', valueFallback: 'What permissions does this plugin need and why?' },
  { labelKey: 'plugins.ai.tplConfigLabel', labelFallback: 'Configuration', valueKey: 'plugins.ai.tplConfigValue', valueFallback: 'How do I configure this plugin? What options are available?' },
  { labelKey: 'plugins.ai.tplCliLabel', labelFallback: 'CLI commands', valueKey: 'plugins.ai.tplCliValue', valueFallback: 'What CLI commands does this plugin provide? List them with their flags and usage.' },
  { labelKey: 'plugins.ai.tplRestLabel', labelFallback: 'REST API', valueKey: 'plugins.ai.tplRestValue', valueFallback: 'What REST API endpoints does this plugin expose? Describe their paths, methods, and purpose.' },
  { labelKey: 'plugins.ai.tplFilesLabel', labelFallback: 'Files', valueKey: 'plugins.ai.tplFilesValue', valueFallback: 'What files or directories does this plugin create or modify?' },
];

export function PluginAIAssistantModal(props: PluginAIAssistantModalProps) {
  return <PluginAssistantConversation key={props.pluginId} {...props} />;
}

function PluginAssistantConversation({
  open, onClose, pluginId, pluginName, onAsk,
}: PluginAIAssistantModalProps) {
  const { locale, t } = useLocale();
  const [draft, setDraft] = useState('');
  const [history, setHistory] = useState<QAItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);
  const composer = useRef<HTMLDivElement>(null);
  const conversation = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => composer.current?.querySelector('textarea')?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (history.length && conversation.current) {
      const list = conversation.current;
      const latest = list.lastElementChild;
      if (latest) {
        list.scrollTop += latest.getBoundingClientRect().top - list.getBoundingClientRect().top;
      }
    }
  }, [history.length]);

  const ask = async () => {
    const question = draft.trim();
    if (!question || submitting.current) return;
    // Keep keyboard focus inside the dialog when the submit button becomes disabled.
    composer.current?.querySelector('textarea')?.focus({ preventScroll: true });
    submitting.current = true;
    setLoading(true);
    setError(null);
    try {
      const response = await onAsk(question);
      setHistory((previous) => [...previous, {
        question, answer: response.answer, timestamp: new Date(), usage: response.usage,
      }]);
      setDraft((current) => current.trim() === question ? '' : current);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('plugins.ai.error', undefined, 'Failed to get AI response'));
    } finally {
      submitting.current = false;
      setLoading(false);
    }
  };

  return (
    <UIModal
      open={open}
      onCancel={onClose}
      width={600}
      centered
      footer={null}
      title={<div className={styles.title}>
        <span>{t('plugins.ai.title', { name: pluginName }, 'Ask {name}')}</span>
        <span className={styles.pluginId}>{pluginId}</span>
      </div>}
    >
      <div className={styles.content}>
        {history.length > 0 && (
          <div className={styles.conversation} ref={conversation} aria-label={t('plugins.ai.conversationAria', undefined, 'Conversation')}>
            {history.map((item, index) => (
              <article className={styles.exchange} key={index}>
                <div className={styles.question}>{item.question}</div>
                <UIMarkdownViewer content={item.answer} />
                <div className={styles.metadata}>
                  <time dateTime={item.timestamp.toISOString()}>{item.timestamp.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</time>
                  <span>{t('plugins.ai.tokens', { count: item.usage.promptTokens + item.usage.completionTokens }, '{count, plural, one {# token} other {# tokens}}')}</span>
                </div>
              </article>
            ))}
          </div>
        )}
        <div className={styles.composer} ref={composer}>
          {error && <UIAlert message={error} variant="error" showIcon />}
          <div className={styles.inputFrame}>
            <UIInputTextArea
              autoFocus
              aria-label={t('plugins.ai.inputAria', undefined, 'Ask about this plugin')}
              placeholder={t('plugins.ai.placeholder', undefined, 'Ask about this plugin…')}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              autoSize={{ minRows: 2, maxRows: 5 }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  void ask();
                }
              }}
            />
            <div className={styles.actions}>
              <span className={styles.shortcut}>Ctrl / ⌘ + Enter</span>
              <UIButton variant="primary" disabled={!draft.trim() || loading} loading={loading}
                icon={<ArrowRight size={15} aria-hidden="true" />} onClick={() => void ask()}>
                {t('plugins.ai.ask', undefined, 'Ask')}
              </UIButton>
            </div>
          </div>
          {!history.length && (
            <div className={styles.suggestions}>
              {QUESTION_TEMPLATES.map((template) => (
                <UIButton key={template.labelKey} variant="link" size="small" disabled={loading} onClick={() => {
                  setDraft(t(template.valueKey, undefined, template.valueFallback));
                  composer.current?.querySelector('textarea')?.focus();
                }}>{t(template.labelKey, undefined, template.labelFallback)}</UIButton>
              ))}
            </div>
          )}
          {loading && <span className={styles.status} role="status">{t('plugins.ai.thinking', undefined, 'Thinking…')}</span>}
        </div>
      </div>
    </UIModal>
  );
}
