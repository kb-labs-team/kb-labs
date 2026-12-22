import * as React from 'react';
import { UIModal } from './UIModal';
import { UIButton } from '../core/UIButton';

export interface UIConfirmModalProps {
  open: boolean;
  title: string;
  description?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  loading?: boolean;
  disabled?: boolean;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

/**
 * Standardized confirmation dialog for destructive or irreversible actions.
 */
export function UIConfirmModal({
  open,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger = false,
  loading = false,
  disabled = false,
  onConfirm,
  onCancel,
}: UIConfirmModalProps) {
  return (
    <UIModal
      open={open}
      centered
      width={440}
      closable={!loading}
      maskClosable={false}
      title={title}
      onCancel={() => {
        if (!loading) {
          onCancel();
        }
      }}
      footer={
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <UIButton disabled={loading} onClick={onCancel}>
            {cancelLabel}
          </UIButton>
          <UIButton
            variant="primary"
            danger={danger}
            loading={loading}
            disabled={disabled}
            onClick={() => { void onConfirm(); }}
          >
            {confirmLabel}
          </UIButton>
        </div>
      }
    >
      {description ? (
        <div style={{ fontSize: 13.5, lineHeight: 1.55, color: 'var(--text-secondary)' }}>
          {description}
        </div>
      ) : null}
    </UIModal>
  );
}
