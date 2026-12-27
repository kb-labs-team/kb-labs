import { useState } from 'react';
import { UIButton, UIInputTextArea, UIMarkdownViewer } from '@kb-labs/sdk/studio';
import { useWorkflowStudioI18n } from '../../i18n/messages';
import styles from './MarkdownViewer.module.css';

interface Props {
  data: unknown;
  editable?: boolean;
  onEdit?: (v: unknown) => void;
}

export function MarkdownViewer({ data, editable, onEdit }: Props) {
  const { t } = useWorkflowStudioI18n();
  const text = typeof data === 'string' ? data : data == null ? '' : JSON.stringify(data, null, 2);
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState(text);

  if (editing && editable) {
    return (
      <div>
        <UIInputTextArea
          aria-label={t('workflow.artifacts.markdownContentAria', undefined, 'Markdown content')}
          value={editValue}
          onChange={(e) => setEditValue(e.target.value)}
          className={styles.textarea}
        />
        <div className={styles.actions}>
          <UIButton
            size="small"
            variant="primary"
            onClick={() => {
              onEdit?.(editValue);
              setEditing(false);
            }}
          >
            {t('workflow.actions.save', undefined, 'Save')}
          </UIButton>
          <UIButton
            size="small"
            variant="default"
            onClick={() => {
              setEditValue(text);
              setEditing(false);
            }}
          >
            {t('workflow.actions.cancel', undefined, 'Cancel')}
          </UIButton>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.container}>
      {editable && (
        <UIButton
          size="small"
          variant="text"
          className={styles.editButton}
          onClick={() => {
            setEditValue(text);
            setEditing(true);
          }}
        >
          {t('workflow.actions.edit', undefined, 'Edit')}
        </UIButton>
      )}
      <UIMarkdownViewer content={text} className={styles.viewer} />
    </div>
  );
}
