import * as React from 'react';
import { UIButton, UIConfirmModal, UIIcon, UIMessage, UIUpload } from '@kb-labs/studio-ui-kit';
import type { UploadProps } from 'antd/es/upload';
import { useSettings } from '@/providers/settings-provider';
import { useStudioTheme } from '@/hooks/use-studio-theme';
import styles from '../pages/settings.module.css';

export function DataPrivacySettings() {
  const { exportSettings, importSettings, resetSettings } = useSettings();
  const { setTheme } = useStudioTheme();
  const [confirmClearOpen, setConfirmClearOpen] = React.useState(false);

  const handleExport = () => {
    try {
      exportSettings();
      UIMessage.success('Settings exported');
    } catch (error) {
      UIMessage.error(`Failed to export settings: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const handleImport: UploadProps['beforeUpload'] = (file) => {
    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        importSettings(String(event.target?.result ?? ''));
        UIMessage.success('Settings imported');
      } catch (error) {
        UIMessage.error(`Failed to import settings: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    reader.onerror = () => UIMessage.error('Failed to read settings file');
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
      UIMessage.success('Local preferences cleared');
    } catch (error) {
      UIMessage.error(`Failed to clear data: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return (
    <>
      <section className={styles.section}>
        <h2>Backup & transfer</h2>
        <div className={styles.row}>
          <div>
            <h3>Export settings</h3>
            <p>Download your current preferences as a JSON backup.</p>
          </div>
          <UIButton icon={<UIIcon name="DownloadOutlined" />} onClick={handleExport}>Export settings</UIButton>
        </div>
        <div className={styles.row}>
          <div>
            <h3>Import settings</h3>
            <p>Restore preferences from a JSON file. This overwrites your current settings.</p>
          </div>
          <UIUpload accept=".json" showUploadList={false} beforeUpload={handleImport}>
            <UIButton icon={<UIIcon name="UploadOutlined" />}>Import settings</UIButton>
          </UIUpload>
        </div>
      </section>
      <section className={styles.section}>
        <h2>Local data</h2>
        <div className={styles.row}>
          <div>
            <h3>Clear local data</h3>
            <p>Remove locally stored preferences and reset Studio defaults. This cannot be undone.</p>
          </div>
          <UIButton danger icon={<UIIcon name="DeleteOutlined" />} onClick={() => setConfirmClearOpen(true)}>
            Clear local data
          </UIButton>
        </div>
      </section>
      <UIConfirmModal
        open={confirmClearOpen}
        title="Clear all local data?"
        description="This will reset all preferences and theme settings to defaults. This cannot be undone."
        confirmLabel="Clear"
        cancelLabel="Cancel"
        danger
        onCancel={() => setConfirmClearOpen(false)}
        onConfirm={handleClearData}
      />
    </>
  );
}
