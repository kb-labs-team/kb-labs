import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { UISelect } from './UISelect';

describe('UISelect', () => {
  // case: S-121.16
  it('can fill the available filter column width', () => {
    const { container } = render(<UISelect fullWidth options={[{ label: 'Long source', value: 'source' }]} />);
    expect((container.querySelector('.ant-select') as HTMLElement).style.width).toBe('100%');
  });
});
