import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UIKitLocaleProvider } from './locale-context';
import { UIStatusBadge } from '../data/UIStatusBadge';
import { UIConfirmModal } from '../overlay/UIConfirmModal';
import { formatBytes, formatDuration, formatRelativeTime } from '../utils/formatters';

describe('UIKitLocaleProvider', () => {
  // case: S-397.5
  it('translates UIKit default statuses, modals, and formatters in Russian while preserving English default', () => {
    const { rerender } = render(
      <UIKitLocaleProvider locale="ru">
        <UIStatusBadge status="healthy" />
      </UIKitLocaleProvider>,
    );
    expect(screen.getByText('Исправно')).toBeTruthy();

    rerender(
      <UIKitLocaleProvider locale="en">
        <UIStatusBadge status="healthy" />
      </UIKitLocaleProvider>,
    );
    expect(screen.getByText('Healthy')).toBeTruthy();

    render(
      <UIKitLocaleProvider locale="ru">
        <UIConfirmModal open title="Удалить?" onConfirm={() => {}} onCancel={() => {}} />
      </UIKitLocaleProvider>,
    );
    expect(screen.getByText('Подтвердить')).toBeTruthy();
    expect(screen.getByText('Отмена')).toBeTruthy();

    expect(formatDuration(1500, 'ru')).toBe('1 с');
    expect(formatBytes(2048, 'ru')).toBe('2 КБ');
    expect(formatRelativeTime(Date.now() - 10_000, Date.now(), 'ru')).toBe('Только что');
    expect(formatDuration(1500)).toBe('1s');
    expect(formatBytes(2048)).toBe('2 KB');
  });
});
