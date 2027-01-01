/**
 * UIModal component - Modal dialog
 *
 * Wraps Ant Design Modal with simplified API.
 * NO hardcoded colors, uses Ant Design theme.
  * @demoArgs {"open":true,"title":"Restart gateway?","description":"Active requests may be interrupted.","children":"The service will restart with its current configuration.","width":520,"closable":true,"centered":true,"maskClosable":false,"okText":"Restart","cancelText":"Cancel"}
 */

import * as React from 'react';
import { Modal as AntModal } from 'antd';
import clsx from 'clsx';
import { UI_OVERLAY_Z_INDEX } from './overlay-layers';
import styles from './UIModal.module.css';

export type UIModalWidth = 'small' | 'default' | 'large' | 'full';

export interface UIModalProps {
  /** Modal open state */
  open: boolean;
  /** Modal title */
  title?: React.ReactNode;
  /** Supporting context displayed under the title */
  description?: React.ReactNode;
  /** Modal content */
  children: React.ReactNode;
  /** Modal width preset */
  width?: UIModalWidth | number;
  /** Show close button */
  closable?: boolean;
  /** Center modal vertically in the viewport */
  centered?: boolean;
  /** Mask closable (click outside to close) */
  maskClosable?: boolean;
  /** Show footer */
  footer?: React.ReactNode | null;
  /** OK button text */
  okText?: string;
  /** Cancel button text */
  cancelText?: string;
  /** OK button loading */
  confirmLoading?: boolean;
  /** OK button handler */
  onOk?: () => void;
  /** Cancel button handler */
  onCancel?: () => void;
  /** Close handler */
  onClose?: () => void;
  /** Destroy modal content when closed */
  destroyOnHidden?: boolean;
  /** Optional z-index override (defaults to UI_OVERLAY_Z_INDEX.modal = 620, above UIDrawer) */
  zIndex?: number;
  /** Optional data-testid forwarded to the modal wrapper */
  testId?: string;
  /** Additional CSS class */
  className?: string;
  /** Additional styles */
  style?: React.CSSProperties;
}

/**
 * UIModal - Modal dialog
 *
 * @example
 * ```tsx
 * <UIModal
 *   open={isOpen}
 *   title="Confirm Action"
 *   onOk={handleOk}
 *   onCancel={handleCancel}
 * >
 *   Are you sure you want to proceed?
 * </UIModal>
 *
 * <UIModal
 *   open={isOpen}
 *   title="Create Workflow"
 *   width="large"
 *   confirmLoading={isSubmitting}
 *   onOk={handleSubmit}
 *   onCancel={() => setIsOpen(false)}
 * >
 *   <WorkflowForm />
 * </UIModal>
 *
 * <UIModal
 *   open={isOpen}
 *   title="Details"
 *   footer={null}
 *   onCancel={() => setIsOpen(false)}
 * >
 *   <DetailsView />
 * </UIModal>
 * ```
 */
export function UIModal({
  open,
  title,
  description,
  children,
  width = 'default',
  closable = true,
  centered = true,
  maskClosable = true,
  footer,
  okText,
  cancelText,
  confirmLoading,
  onOk,
  onCancel,
  onClose,
  destroyOnHidden,
  zIndex = UI_OVERLAY_Z_INDEX.modal,
  testId,
  className,
  style,
}: UIModalProps) {
  const widthMap: Record<UIModalWidth, number | string> = {
    small: 416,
    default: 520,
    large: 800,
    full: 'calc(100vw - 64px)',
  };

  const modalWidth = typeof width === 'number' ? width : widthMap[width];

  return (
    <AntModal
      open={open}
      title={description ? (
        <div>
          {title}
          <div className={styles.description}>{description}</div>
        </div>
      ) : title}
      width={modalWidth}
      closable={closable}
      centered={centered}
      maskClosable={maskClosable}
      footer={footer}
      okText={okText}
      cancelText={cancelText}
      confirmLoading={confirmLoading}
      onOk={onOk}
      onCancel={onCancel || onClose}
      destroyOnHidden={destroyOnHidden}
      zIndex={zIndex}
      modalRender={
        testId
          ? (node) => (
              <div data-testid={testId} className={styles.testIdContents}>
                {node}
              </div>
            )
          : undefined
      }
      wrapClassName={styles.wrap}
      className={clsx(
        styles.modal,
        !title && !description && styles.titleless,
        !title && !description && closable && styles.titlelessClosable,
        footer === null && styles.footerless,
        className,
      )}
      style={style}
    >
      {children}
    </AntModal>
  );
}

/**
 * UIModalConfirm - Confirmation modal shorthand
 */
export const UIModalConfirm = AntModal.confirm;

/**
 * UIModalInfo - Info modal shorthand
 */
export const UIModalInfo = AntModal.info;

/**
 * UIModalSuccess - Success modal shorthand
 */
export const UIModalSuccess = AntModal.success;

/**
 * UIModalError - Error modal shorthand
 */
export const UIModalError = AntModal.error;

/**
 * UIModalWarning - Warning modal shorthand
 */
export const UIModalWarning = AntModal.warning;
