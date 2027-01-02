'use client';

import { Monitor, Moon, Sun } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useTheme } from './ThemeProvider';
import s from './ThemeToggle.module.css';

export function ThemeToggle() {
  const t = useTranslations('header');
  const { mode, toggle } = useTheme();
  const modeLabel = t(`theme.${mode}`);
  const nextMode = mode === 'system' ? 'light' : mode === 'light' ? 'dark' : 'system';
  const label = t('theme.current', { mode: modeLabel, next: t('theme.switchTo', { mode: t(`theme.${nextMode}`) }) });
  return (
    <button
      className={s.btn}
      onClick={toggle}
      aria-label={label}
      title={label}
      type="button"
    >
      {mode === 'system' ? (
        <Monitor size={16} strokeWidth={1.75} aria-hidden="true" />
      ) : mode === 'light' ? (
        <Moon size={16} strokeWidth={1.75} aria-hidden="true" />
      ) : (
        <Sun size={16} strokeWidth={1.75} aria-hidden="true" />
      )}
    </button>
  );
}
