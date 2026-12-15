import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { UIJsonViewer } from './UIJsonViewer';

describe('UIJsonViewer', () => {
  // case: S-121.16
  it('wraps long unbroken values inside the viewer when requested', () => {
    const { container } = render(<UIJsonViewer data={{ agent: 'x'.repeat(300) }} wrapLines />);
    const pre = container.querySelector('pre');
    expect(pre?.style.whiteSpace).toBe('pre-wrap');
    expect(pre?.style.overflowWrap).toBe('anywhere');
  });

  // case: S-121.16
  it('preserves the default preformatted view', () => {
    const { container } = render(<UIJsonViewer data={{ value: 'sample' }} />);
    expect(container.querySelector('pre')?.style.whiteSpace).toBe('pre');
  });
});
