'use client';

import { useMemo, useState } from 'react';
import { ConfigProvider } from 'antd';
import { Moon, Sun } from 'lucide-react';
import { UIButton, UISegmented, UITabs } from '@kb-labs/sdk/studio';
import { MemoryRouter } from 'react-router-dom';
import { createDocsStudioTheme } from '@/lib/studio-antd-theme';
import { useTheme } from './ThemeProvider';
import './UiKitPreview.css';

const tabs = [
  { key: 'overview', label: 'Overview', children: <p>Overview content</p> },
  { key: 'api', label: 'API', children: <p>API content</p> },
  { key: 'examples', label: 'Examples', children: <p>Examples content</p> },
];

export function UiKitPreview({ name }: { name: 'buttons' | 'tabs' | 'segmented' }) {
  const { theme: docsTheme } = useTheme();
  const [override, setOverride] = useState<'dark' | 'light' | null>(null);
  const isDark = override ? override === 'dark' : docsTheme === 'dark';
  const studioTheme = useMemo(() => createDocsStudioTheme(isDark), [isDark]);

  return (
    <div className="uiKitPreview" data-stage-theme={override ?? undefined}>
      <div className="uiKitPreview__toolbar">
        <span>Interactive preview</span>
        <button
          type="button"
          className="uiKitToolBtn"
          onClick={() => setOverride(isDark ? 'light' : 'dark')}
          aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
        >
          {isDark ? (
            <Sun size={14} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <Moon size={14} strokeWidth={1.75} aria-hidden="true" />
          )}
          <span>{isDark ? 'Dark' : 'Light'}</span>
        </button>
      </div>
      <ConfigProvider theme={studioTheme} wave={{ disabled: true }}>
        <div className="uiKitPreview__stage">
          {name === 'buttons' && (
            <div className="uiKitPreview__row">
              {(['sm', 'md', 'lg'] as const).map((size) => (
                <UIButton key={size} size={size} variant="primary">Button {size}</UIButton>
              ))}
              <UIButton size="md" variant="default">Default</UIButton>
              <UIButton size="md" variant="text">Text</UIButton>
            </div>
          )}
          {name === 'segmented' && (
            <div className="uiKitPreview__stack">
              {(['sm', 'md', 'lg'] as const).map((size) => (
                <UISegmented key={size} size={size} defaultValue="Design" options={['Design', 'Build', 'Ship']} />
              ))}
            </div>
          )}
          {name === 'tabs' && (
            <MemoryRouter>
              <div className="uiKitPreview__stack">
                <UITabs items={tabs} variant="underline" size="sm" />
                <UITabs items={tabs} variant="card" size="lg" />
              </div>
            </MemoryRouter>
          )}
        </div>
      </ConfigProvider>
    </div>
  );
}
