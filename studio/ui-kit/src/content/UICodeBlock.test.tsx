import * as React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { UIKitLocaleProvider } from '../i18n/locale-context';
import { UICodeBlock } from './UICodeBlock';

describe('UICodeBlock', () => {
  it('renders header metadata, code content, copy button, and wrap toggle', () => {
    render(<UICodeBlock title="Config" language="json" code='{"ok":true}' />);

    expect(screen.getByText('Config')).toBeInTheDocument();
    expect(screen.getByText('json')).toBeInTheDocument();
    expect(screen.getByText('{"ok":true}')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeInTheDocument();

    const wrapButton = screen.getByRole('button', { name: 'Wrap' });
    expect(wrapButton).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(wrapButton);
    expect(screen.getByRole('button', { name: 'No wrap' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('localizes wrap toggle and copy button aria-label in Russian', () => {
    render(
      <UIKitLocaleProvider locale="ru">
        <UICodeBlock title="Конфигурация" code='{"ok":true}' />
      </UIKitLocaleProvider>,
    );

    expect(screen.getByRole('button', { name: 'Копировать код' })).toBeInTheDocument();
    const wrapButton = screen.getByRole('button', { name: 'Переносить строки' });
    fireEvent.click(wrapButton);
    expect(screen.getByRole('button', { name: 'Без переноса' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('stacks wrap and unwrap labels in the toggle button to keep width stable', () => {
    render(<UICodeBlock code="const x = 1;" />);

    const wrapButton = screen.getByRole('button', { name: 'Wrap' });
    const wrapLabel = screen.getByText('Wrap');
    const unwrapLabel = screen.getByText('No wrap');
    expect(wrapLabel.parentElement?.className).toContain('toggleLabelStack');
    expect(wrapLabel).toHaveAttribute('aria-hidden', 'false');
    expect(unwrapLabel).toHaveAttribute('aria-hidden', 'true');

    fireEvent.click(wrapButton);
    expect(wrapLabel).toHaveAttribute('aria-hidden', 'true');
    expect(unwrapLabel).toHaveAttribute('aria-hidden', 'false');
    expect(screen.getByRole('button', { name: 'No wrap' })).toBeInTheDocument();
  });
});
