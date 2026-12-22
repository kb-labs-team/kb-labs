import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UITag } from './UITag';

describe('UITag', () => {
  it('renders tag content', () => {
    render(<UITag>Active</UITag>);
    expect(screen.getByText('Active')).toBeInTheDocument();
  });

  // Regression guard: UITag.module.css used to be imported for side effects
  // only, with class names hardcoded as literal strings ('kb-ui-tag',
  // 'kb-ui-tag--clickable') to work around tsup/esbuild's lack of CSS
  // Modules support (styles.className was always {}). Now that
  // css-modules-plugin.js fixes the underlying build, the component uses a
  // real `styles` import — this guards against `styles['kb-ui-tag']`
  // silently going back to undefined.
  it('applies the CSS Modules base class', () => {
    render(<UITag>Active</UITag>);
    expect(screen.getByText('Active').className).toContain('kb-ui-tag');
  });

  it('applies the clickable variant class only when onClick is provided', () => {
    const { rerender } = render(<UITag>Plain</UITag>);
    expect(screen.getByText('Plain').className).not.toContain('kb-ui-tag--clickable');

    rerender(<UITag onClick={vi.fn()}>Clickable</UITag>);
    expect(screen.getByText('Clickable').className).toContain('kb-ui-tag--clickable');
  });

  it('maps legacy green, orange, and red presets to semantic tones and preserves custom colors', () => {
    const { rerender } = render(<UITag color="green">Healthy</UITag>);
    expect(screen.getByText('Healthy').className).toContain('ant-tag-success');
    rerender(<UITag color="orange">Pending</UITag>);
    expect(screen.getByText('Pending').className).toContain('ant-tag-warning');
    rerender(<UITag color="red">Failed</UITag>);
    expect(screen.getByText('Failed').className).toContain('ant-tag-error');

    rerender(<UITag color="lime">Lime</UITag>);
    expect(screen.getByText('Lime').className).toContain('ant-tag-success');
    rerender(<UITag color="gold">Gold</UITag>);
    expect(screen.getByText('Gold').className).toContain('ant-tag-warning');
    rerender(<UITag color="volcano">Volcano</UITag>);
    expect(screen.getByText('Volcano').className).toContain('ant-tag-warning');
    rerender(<UITag color="magenta">Magenta</UITag>);
    expect(screen.getByText('Magenta').className).toContain('ant-tag-error');

    for (const preset of ['cyan', 'blue', 'purple', 'geekblue', 'info', 'processing']) {
      rerender(<UITag color={preset}>{preset}</UITag>);
      expect(screen.getByText(preset).className).toContain('ant-tag-processing');
    }

    for (const neutral of ['default', 'neutral', 'gray', 'grey']) {
      rerender(<UITag color={neutral}>{neutral}</UITag>);
      const cls = screen.getByText(neutral).className;
      expect(cls).not.toContain(`ant-tag-${neutral}`);
      expect(cls).not.toContain('ant-tag-processing');
      expect(cls).not.toContain('ant-tag-success');
      expect(cls).not.toContain('ant-tag-warning');
      expect(cls).not.toContain('ant-tag-error');
    }

    rerender(<UITag color="#123456">Custom</UITag>);
    expect(screen.getByText('Custom')).toHaveStyle({ backgroundColor: 'rgb(18, 52, 86)' });
  });
});
