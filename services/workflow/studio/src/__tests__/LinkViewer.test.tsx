// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { LinkViewer, toSafeArtifactHref } from '../components/artifacts/LinkViewer';

describe('LinkViewer artifact URL safety', () => {
  // case: S-381.6
  it('blocks javascript, data, vbscript, protocol-relative, backslash, and control-char URLs', () => {
    const unsafe = [
      'javascript:alert(1)',
      '  JaVaScRiPt:fetch("/api/auth/apps")',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '//evil.example/payload',
      '/\\evil.example/payload',
      'https://example.com/\u0000evil',
      'https://example.com/\u202Eevil',
      'https://example.com/a\\b',
    ];
    for (const url of unsafe) {
      expect(toSafeArtifactHref(url)).toBeNull();
      const { container } = render(<LinkViewer data={url} label="Artifact" />);
      expect(container.querySelector('a')).toBeNull();
      expect(container.querySelector('[data-blocked-url="true"]')).not.toBeNull();
      expect(container.textContent).toContain('blocked unsafe URL scheme');
    }
  });

  // case: S-381.6
  it('allows https, http, and single-slash relative artifact links', () => {
    expect(toSafeArtifactHref('https://docs.example.com/report')).toBe('https://docs.example.com/report');
    expect(toSafeArtifactHref('http://localhost:4000/runs/1')).toBe('http://localhost:4000/runs/1');
    expect(toSafeArtifactHref('/workflows/runs/1')).toBe('/workflows/runs/1');

    const { container } = render(<LinkViewer data="https://docs.example.com/report" label="Report" />);
    const anchor = container.querySelector('a');
    expect(anchor?.getAttribute('href')).toBe('https://docs.example.com/report');
    expect(anchor?.getAttribute('rel')).toBe('noopener noreferrer');
  });
});
