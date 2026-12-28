import { UIKbd, UIModal } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { formatShortcut, isMacPlatform, STUDIO_SHORTCUTS, type StudioShortcutGroup } from '@/utils/hotkeys';
import styles from './shortcuts-help-modal.module.css';

export interface ShortcutsHelpModalProps {
  open: boolean;
  onClose: () => void;
}

const GROUPS: Array<{ key: StudioShortcutGroup; label: string }> = [
  { key: 'general', label: 'General' },
  { key: 'navigation', label: 'Navigation' },
  { key: 'go-to', label: 'Go to (core pages)' },
];

export function ShortcutsHelpModal({ open, onClose }: ShortcutsHelpModalProps) {
  const { t } = useLocale();
  const mac = isMacPlatform();
  const groupLabels: Record<StudioShortcutGroup, string> = {
    general: t('shell.shortcuts.groups.general', undefined, 'General'),
    navigation: t('shell.shortcuts.groups.navigation', undefined, 'Navigation'),
    'go-to': t('shell.shortcuts.groups.go-to', undefined, 'Go to (core pages)'),
  };

  return (
    <UIModal
      open={open}
      onCancel={onClose}
      footer={null}
      width={460}
      title={t('shell.keyboardShortcuts', undefined, 'Keyboard shortcuts')}
    >
      <div className={styles.container}>
        {GROUPS.map((group) => {
          const items = STUDIO_SHORTCUTS.filter((s) => s.group === group.key);
          return (
            <section key={group.key}>
              <div className={styles.groupLabel}>{groupLabels[group.key]}</div>
              <div className={styles.list}>
                {items.map((item, idx) => (
                  <div
                    key={item.id}
                    className={idx > 0 ? `${styles.row} ${styles.rowDivider}` : styles.row}
                  >
                    <span>{t(`shell.shortcuts.items.${item.id}`, undefined, item.label)}</span>
                    <UIKbd size="sm" isMac={mac}>
                      {formatShortcut(item, mac)}
                    </UIKbd>
                  </div>
                ))}
              </div>
            </section>
          );
        })}

        <p className={styles.notice}>
          {t(
            'shell.shortcuts.pauseNotice',
            undefined,
            'Single-key and Go-to shortcuts pause automatically on plugin pages so plugins can use their own.',
          )}
        </p>
      </div>
    </UIModal>
  );
}
