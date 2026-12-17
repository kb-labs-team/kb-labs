/**
 * Markdown editing with a rendered preview.
 * @demoArgs {"value":"# Project notes\n\nWrite **Markdown** here.","preview":"split"}
 */
import * as React from 'react';
import { UIInputTextArea } from '../form/UIInput';
import { UISegmented } from '../navigation/UISegmented';
import { UIMarkdownViewer } from './UIMarkdownViewer';
import styles from './UIMarkdownEditor.module.css';

export interface UIMarkdownEditorProps {
  /** Controlled Markdown source. */
  value: string;
  /** Called when the source changes. */
  onChange: (value: string) => void;
  /** Accessible name of the source field. */
  'aria-label'?: string;
  /** Placeholder for the source field. */
  placeholder?: string;
  /** Show the preview alongside the source or switch between views. */
  preview?: 'split' | 'toggle';
  /** Prevent editing the source. */
  disabled?: boolean;
  /** Initial number of source rows. */
  rows?: number;
}

export function UIMarkdownEditor({
  value, onChange, 'aria-label': ariaLabel = 'Markdown editor', placeholder,
  preview = 'toggle', disabled = false, rows = 16,
}: UIMarkdownEditorProps) {
  const [view, setView] = React.useState<'Write' | 'Preview'>('Write');
  const split = preview === 'split';
  const showSource = split || view === 'Write';
  const showPreview = split || view === 'Preview';

  return <div className={styles.editor}>
    {!split && <UISegmented size="small" aria-label="Markdown view" value={view}
      options={['Write', 'Preview']} onChange={next => setView(next as 'Write' | 'Preview')} />}
    <div className={split ? styles.split : styles.panels}>
      {showSource && <div className={styles.pane}>
        {split && <div className={styles.label}>Write</div>}
        <UIInputTextArea aria-label={ariaLabel} value={value} onChange={event => onChange(event.target.value)}
          placeholder={placeholder} disabled={disabled} rows={rows} className={styles.source} />
      </div>}
      {showPreview && <div className={styles.pane} aria-label="Markdown preview">
        {split && <div className={styles.label}>Preview</div>}
        <div className={styles.preview}>
          {value.trim() ? <UIMarkdownViewer content={value} style={{ padding: 0 }} /> : <span className={styles.label}>Nothing to preview yet.</span>}
        </div>
      </div>}
    </div>
  </div>;
}
