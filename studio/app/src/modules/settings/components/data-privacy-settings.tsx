import { UIButton, UIMessage, UIUpload, UIIcon, UIPopconfirm } from '@kb-labs/studio-ui-kit';
import type { UploadProps } from 'antd/es/upload';
import { useSettings } from '@/providers/settings-provider';
import styles from '../pages/settings.module.css';

export function DataPrivacySettings() {
  const { exportSettings, importSettings, resetSettings } = useSettings();

  const handleExport = () => {
    try {
      exportSettings();
      UIMessage.success('Settings exported successfully');
    } catch (error) {
      UIMessage.error(`Failed to export settings: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const handleImport: UploadProps['beforeUpload'] = file => {
    const reader = new FileReader();
    reader.onload = event => {
      try {
        importSettings(String(event.target?.result ?? ''));
        UIMessage.success('Settings imported successfully');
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
      localStorage.clear();
      UIMessage.success('All local data cleared successfully');
    } catch (error) {
      UIMessage.error(`Failed to clear data: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return (
    <>
      <section className={styles.section}>
        <h2>Backup & Transfer</h2>
        <div className={styles.row}>
          <div><h3>Export Settings</h3><p>Download your current preferences as a JSON backup.</p></div>
          <UIButton icon={<UIIcon name="DownloadOutlined" />} onClick={handleExport}>Export Settings</UIButton>
        </div>
        <div className={styles.row}>
          <div><h3>Import Settings</h3><p>Restore preferences from a JSON file. This overwrites your current settings.</p></div>
          <UIUpload accept=".json" showUploadList={false} beforeUpload={handleImport}>
            <UIButton icon={<UIIcon name="UploadOutlined" />}>Import Settings</UIButton>
          </UIUpload>
        </div>
      </section>
      <section className={styles.section}>
        <h2>Local data</h2>
        <div className={styles.row}>
          <div><h3>Clear Local Data</h3><p>Remove locally stored data and reset preferences. This cannot be undone.</p></div>
          <UIPopconfirm title="Clear all local data?" description="This will reset all settings to defaults and cannot be undone."
            onConfirm={handleClearData} okText="Clear" okButtonProps={{ danger: true }}>
            <UIButton danger icon={<UIIcon name="DeleteOutlined" />}>Clear All Data</UIButton>
          </UIPopconfirm>
        </div>
      </section>
    </>
  );
}
