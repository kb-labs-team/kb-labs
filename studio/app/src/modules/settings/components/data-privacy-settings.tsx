import * as React from 'react';
import { UIButton, UIConfirmModal, UIIcon, UIMessage, UIUpload } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import type { UploadProps } from 'antd/es/upload';
import { useSettings } from '@/providers/settings-provider';
import { useStudioTheme } from '@/hooks/use-studio-theme';
import styles from '../pages/settings.module.css';

export function DataPrivacySettings() {
  const { t } = useLocale();
  const { exportSettings, importSettings, resetSettings } = useSettings();
  const { setTheme } = useStudioTheme();
  const [confirmClearOpen, setConfirmClearOpen] = React.useState(false);

  const handleExport = () => {
    try {
      exportSettings();
      UIMessage.success(t('settings.privacy.exportSuccess', undefined, 'Settings exported'));
    } catch (error) {
      UIMessage.error(
        t('settings.privacy.exportError', { error: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  const handleImport: UploadProps['beforeUpload'] = (file) => {
    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        importSettings(String(event.target?.result ?? ''));
        UIMessage.success(t('settings.privacy.importSuccess', undefined, 'Settings imported'));
      } catch (error) {
        UIMessage.error(
          t('settings.privacy.importError', { error: error instanceof Error ? error.message : String(error) }),
        );
      }
    };
    reader.onerror = () => UIMessage.error(t('settings.privacy.readError', undefined, 'Failed to read settings file'));
    reader.readAsText(file);
    return false;
  };

  const handleClearData = () => {
    try {
      resetSettings();
      setTheme('auto');
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith('kb-studio-')) {
          localStorage.removeItem(key);
        }
      }
      setConfirmClearOpen(false);
      UIMessage.success(t('settings.privacy.clearSuccess', undefined, 'Local preferences cleared'));
    } catch (error) {
      UIMessage.error(
        t('settings.privacy.clearError', { error: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  return (
    <>
      <section className={styles.panelSection}>
        <div className={styles.panelSectionHeader}>
          <h2>{t('settings.privacy.backupHeading', undefined, 'Backup & transfer')}</h2>
        </div>
        <div className={styles.panel}>
          <div className={`${styles.panelRow} ${styles.panelRowWrap}`}>
            <div className={styles.panelRowContent}>
              <h3>{t('settings.privacy.exportTitle', undefined, 'Export settings')}</h3>
              <p>{t('settings.privacy.exportDescription', undefined, 'Download your current preferences as a JSON backup.')}</p>
            </div>
            <div className={styles.panelRowControl}>
              <UIButton icon={<UIIcon name="DownloadOutlined" />} onClick={handleExport}>
                {t('settings.privacy.exportAction', undefined, 'Export settings')}
              </UIButton>
            </div>
          </div>
          <div className={`${styles.panelRow} ${styles.panelRowWrap}`}>
            <div className={styles.panelRowContent}>
              <h3>{t('settings.privacy.importTitle', undefined, 'Import settings')}</h3>
              <p>{t('settings.privacy.importDescription', undefined, 'Restore preferences from a JSON file. This overwrites your current settings.')}</p>
            </div>
            <div className={styles.panelRowControl}>
              <UIUpload accept=".json" showUploadList={false} beforeUpload={handleImport}>
                <UIButton icon={<UIIcon name="UploadOutlined" />}>
                  {t('settings.privacy.importAction', undefined, 'Import settings')}
                </UIButton>
              </UIUpload>
            </div>
          </div>
        </div>
      </section>
      <section className={styles.panelSection}>
        <div className={styles.panelSectionHeader}>
          <h2>{t('settings.privacy.localDataHeading', undefined, 'Local data')}</h2>
        </div>
        <div className={`${styles.panel} ${styles.panelDanger}`}>
          <div className={`${styles.panelRow} ${styles.panelRowWrap}`}>
            <div className={styles.panelRowContent}>
              <h3>{t('settings.privacy.clearTitle', undefined, 'Clear local data')}</h3>
              <p>{t('settings.privacy.clearDescription', undefined, 'Remove locally stored preferences and reset Studio defaults. This cannot be undone.')}</p>
            </div>
            <div className={styles.panelRowControl}>
              <UIButton danger icon={<UIIcon name="DeleteOutlined" />} onClick={() => setConfirmClearOpen(true)}>
                {t('settings.privacy.clearAction', undefined, 'Clear local data')}
              </UIButton>
            </div>
          </div>
        </div>
      </section>
      <UIConfirmModal
        open={confirmClearOpen}
        title={t('settings.privacy.confirmTitle', undefined, 'Clear all local data?')}
        description={t('settings.privacy.confirmDescription', undefined, 'This will reset all preferences, language, and theme settings to defaults. This cannot be undone.')}
        confirmLabel={t('settings.privacy.confirmAction', undefined, 'Clear')}
        cancelLabel={t('common.cancel', undefined, 'Cancel')}
        danger
        onCancel={() => setConfirmClearOpen(false)}
        onConfirm={handleClearData}
      />
    </>
  );
}
