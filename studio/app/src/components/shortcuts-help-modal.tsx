import { UIKbd, UIModal } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { formatShortcut, isMacPlatform, STUDIO_SHORTCUTS, type StudioShortcutGroup } from '@/utils/hotkeys';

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
      <div style={{ display: 'flex', flexDirection: 'column', gap: 20, paddingTop: 4 }}>
        {GROUPS.map((group) => {
          const items = STUDIO_SHORTCUTS.filter((s) => s.group === group.key);
          return (
            <section key={group.key}>
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 500,
                  letterSpacing: '0.06em',
                  textTransform: 'uppercase',
                  color: 'var(--text-tertiary)',
                  marginBottom: 8,
                }}
              >
                {groupLabels[group.key]}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                {items.map((item, idx) => (
                  <div
                    key={item.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                      padding: '7px 0',
                      borderTop: idx > 0 ? '1px solid var(--border-hairline, var(--border-primary))' : undefined,
                      fontSize: 13,
                      color: 'var(--text-primary)',
                    }}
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

        <p style={{ margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--text-tertiary)' }}>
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
