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
    const pre = container.querySelector('pre');
    expect(pre?.style.whiteSpace).toBe('pre');
    expect(pre?.style.fontFamily).toContain('var(--font-mono');
  });

  // case: S-381.6
  it('renders HTML, script, and escaped-quote payloads as inert text nodes with syntax spans', () => {
    const payload = {
      xss: '<script>alert(1)</script>',
      img: '<img src=x onerror=alert(1)>',
      quoted: 'foo" onload="alert(1)',
      ok: true,
      count: 42,
      empty: null,
    };
    const { container } = render(<UIJsonViewer data={payload} showLineNumbers />);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('<script>alert(1)</script>');
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(container.textContent).toContain('foo\\" onload=\\"alert(1)');
    expect(container.querySelectorAll('pre span').length).toBeGreaterThan(5);
  });
});
