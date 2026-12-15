import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { UIModal, UIInputTextArea, UIButton, UIMarkdownViewer, UIAlert } from '@kb-labs/studio-ui-kit';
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
  { label: 'Overview', value: 'What does this plugin do? Explain its main features and use cases.' },
  { label: 'Permissions', value: 'What permissions does this plugin need and why?' },
  { label: 'Configuration', value: 'How do I configure this plugin? What options are available?' },
  { label: 'CLI commands', value: 'What CLI commands does this plugin provide? List them with their flags and usage.' },
  { label: 'REST API', value: 'What REST API endpoints does this plugin expose? Describe their paths, methods, and purpose.' },
  { label: 'Files', value: 'What files or directories does this plugin create or modify?' },
];

export function PluginAIAssistantModal(props: PluginAIAssistantModalProps) {
  return <PluginAssistantConversation key={props.pluginId} {...props} />;
}

function PluginAssistantConversation({
  open, onClose, pluginId, pluginName, onAsk,
}: PluginAIAssistantModalProps) {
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
      setError(err instanceof Error ? err.message : 'Failed to get AI response');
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
        <span>Ask {pluginName}</span>
        <span className={styles.pluginId}>{pluginId}</span>
      </div>}
    >
      <div className={styles.content}>
        {history.length > 0 && (
          <div className={styles.conversation} ref={conversation} aria-label="Conversation">
            {history.map((item, index) => (
              <article className={styles.exchange} key={index}>
                <div className={styles.question}>{item.question}</div>
                <UIMarkdownViewer content={item.answer} />
                <div className={styles.metadata}>
                  <time dateTime={item.timestamp.toISOString()}>{item.timestamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
                  <span>{item.usage.promptTokens + item.usage.completionTokens} tokens</span>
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
              aria-label="Ask about this plugin"
              placeholder="Ask about this plugin…"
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
                Ask
              </UIButton>
            </div>
          </div>
          {!history.length && (
            <div className={styles.suggestions}>
              {QUESTION_TEMPLATES.map((template) => (
                <UIButton key={template.label} variant="link" size="small" disabled={loading} onClick={() => {
                  setDraft(template.value);
                  composer.current?.querySelector('textarea')?.focus();
                }}>{template.label}</UIButton>
              ))}
            </div>
          )}
          {loading && <span className={styles.status} role="status">Thinking…</span>}
        </div>
      </div>
    </UIModal>
  );
}
