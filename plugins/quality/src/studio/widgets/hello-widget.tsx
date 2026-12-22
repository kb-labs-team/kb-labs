import type { FC } from 'react';
import { usePluginI18n } from '@kb-labs/sdk/studio';

export interface HelloWidgetProps {
  message: string;
  target?: string;
}

export const HelloWidget: FC<HelloWidgetProps> = ({ message, target }) => {
  const { t } = usePluginI18n('@kb-labs/quality');

  return (
    <section
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '0.5rem',
        padding: '1rem'
      }}
    >
      <h2 style={{ margin: 0 }}>{t('widget.hello.title', undefined, 'Hello from Plugin Template')}</h2>
      <p style={{ margin: 0 }}>{message}</p>
      {target ? (
        <small style={{ color: 'var(--text-secondary)' }}>
          {t('widget.hello.target', { target }, `Target: ${target}`)}
        </small>
      ) : null}
    </section>
  );
};

export default HelloWidget;


