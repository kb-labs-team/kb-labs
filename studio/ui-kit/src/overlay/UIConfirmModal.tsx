import * as React from 'react';
import { UIModal } from './UIModal';
import { UIButton } from '../core/UIButton';
import { useUIKitLocale } from '../i18n/locale-context';
import { UI_OVERLAY_Z_INDEX } from './overlay-layers';
import styles from './UIModal.module.css';

export interface UIConfirmModalProps {
  open: boolean;
  title: string;
  description?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  loading?: boolean;
  disabled?: boolean;
  /** Optional z-index override (defaults to UI_OVERLAY_Z_INDEX.confirmModal = 660, above UIDrawer and UIModal) */
  zIndex?: number;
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
  confirmLabel,
  cancelLabel,
  danger = false,
  loading = false,
  disabled = false,
  zIndex = UI_OVERLAY_Z_INDEX.confirmModal,
  onConfirm,
  onCancel,
}: UIConfirmModalProps) {
  const { messages } = useUIKitLocale();
  return (
    <UIModal
      open={open}
      centered
      width={440}
      zIndex={zIndex}
      closable={!loading}
      maskClosable={false}
      title={title}
      onCancel={() => {
        if (!loading) {
          onCancel();
        }
      }}
      footer={
        <div className={styles.confirmFooter}>
          <UIButton disabled={loading} onClick={onCancel}>
            {cancelLabel ?? messages.confirm.cancel}
          </UIButton>
          <UIButton
            variant="primary"
            danger={danger}
            loading={loading}
            disabled={disabled}
            onClick={() => { void onConfirm(); }}
          >
            {confirmLabel ?? messages.confirm.ok}
          </UIButton>
        </div>
      }
    >
      {description ? (
        <div className={styles.confirmDescription}>
          {description}
        </div>
      ) : null}
    </UIModal>
  );
}
