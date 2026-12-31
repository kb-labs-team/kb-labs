import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { UISelect } from './UISelect';
import styles from './UISelect.module.css';

describe('UISelect', () => {
  // case: S-121.16
  it('can fill the available filter column width', () => {
    const { container } = render(<UISelect fullWidth options={[{ label: 'Long source', value: 'source' }]} />);
    expect((container.querySelector('.ant-select') as HTMLElement).style.width).toBe('100%');
  });

  // case: S-395.10
  it('applies width presets, fullWidth alias, and default min-width class safely', () => {
    const { container: bare } = render(<UISelect options={[{ label: 'Dev', value: 'dev' }]} />);
    const bareEl = bare.querySelector('.ant-select') as HTMLElement;
    expect(bareEl).toHaveClass(styles.select!);
    expect(bareEl).toHaveClass(styles.defaultMinWidth!);

    const cases: Array<[Parameters<typeof UISelect>[0]['width'], string]> = [
      ['sm', '120px'],
      ['md', '168px'],
      ['lg', '240px'],
      ['full', '100%'],
      [300, '300px'],
      ['18rem', '18rem'],
    ];

    for (const [preset, expected] of cases) {
      const { container } = render(<UISelect width={preset} options={[{ label: 'Dev', value: 'dev' }]} />);
      const el = container.querySelector('.ant-select') as HTMLElement;
      expect(el.style.width).toBe(expected);
      expect(el).toHaveClass(styles.select!);
      expect(el).not.toHaveClass(styles.defaultMinWidth!);
    }

    const { container: styled } = render(
      <UISelect style={{ width: '96px' }} options={[{ label: 'Dev', value: 'dev' }]} />,
    );
    const styledEl = styled.querySelector('.ant-select') as HTMLElement;
    expect(styledEl.style.width).toBe('96px');
    expect(styledEl).not.toHaveClass(styles.defaultMinWidth!);
  });

  // case: S-395.10
  it('defaults popupMatchSelectWidth to false and merges popup classNames safely', () => {
    render(
      <UISelect
        open
        classNames={{ popup: { root: 'caller-popup' } }}
        options={[{ label: 'Very long environment option name', value: 'env' }]}
      />,
    );

    const dropdown = document.querySelector('.ant-select-dropdown') as HTMLElement;
    expect(dropdown).toBeTruthy();
    expect(dropdown).toHaveClass(styles.popup!);
    expect(dropdown).toHaveClass('caller-popup');
    // popupMatchSelectWidth={false} leaves inline width unset instead of matching trigger width
    expect(dropdown.style.width).toBe('');
  });

  // case: S-395.10
  it('defaults maxTagCount to responsive for multiple mode', () => {
    const { container } = render(
      <UISelect
        mode="multiple"
        value={['a', 'b']}
        options={[
          { label: 'Alpha', value: 'a' },
          { label: 'Beta', value: 'b' },
        ]}
      />,
    );

    expect(container.querySelector('.ant-select-selection-overflow')).toBeTruthy();
    expect(container.querySelector('.ant-select-selection-overflow-item-rest')).toBeTruthy();
  });

  // case: S-395.10
  it('renders option description inside the popup only and keeps the closed trigger concise', () => {
    const { container } = render(
      <UISelect
        open
        value="prod"
        options={[
          {
            label: 'Production',
            value: 'prod',
            icon: <span data-testid="env-icon">*</span>,
            description: 'Live customer traffic',
          },
          {
            label: 'Staging',
            value: 'staging',
            description: 'Pre-release cluster',
          },
        ]}
      />,
    );

    const triggerItem = container.querySelector('.ant-select-selection-item') as HTMLElement;
    expect(triggerItem).toBeTruthy();
    expect(triggerItem.textContent).toContain('Production');
    expect(triggerItem.textContent).not.toContain('Live customer traffic');
    expect(triggerItem.querySelector('[data-testid="env-icon"]')).toBeTruthy();

    const dropdown = document.querySelector('.ant-select-dropdown') as HTMLElement;
    expect(dropdown.textContent).toContain('Live customer traffic');
    expect(dropdown.textContent).toContain('Pre-release cluster');
  });
});
