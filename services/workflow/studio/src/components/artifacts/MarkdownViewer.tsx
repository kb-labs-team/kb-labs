import { useState } from 'react';
import { UIButton, UIInputTextArea, UIMarkdownViewer } from '@kb-labs/sdk/studio';
import { useWorkflowStudioI18n } from '../../i18n/messages';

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
          style={{
            minHeight: 200,
            fontFamily: 'monospace',
            fontSize: 13,
          }}
        />
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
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
    <div style={{ position: 'relative' }}>
      {editable && (
        <UIButton
          size="small"
          variant="text"
          style={{ float: 'right' }}
          onClick={() => {
            setEditValue(text);
            setEditing(true);
          }}
        >
          {t('workflow.actions.edit', undefined, 'Edit')}
        </UIButton>
      )}
      <UIMarkdownViewer
        content={text}
        style={{
          padding: 0,
          fontSize: 13,
          lineHeight: 1.6,
          color: 'var(--text-primary)',
        }}
      />
    </div>
  );
}
