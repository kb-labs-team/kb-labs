// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { sanitizeDiagramSvg, sanitizeDownloadFilename } from '../../src/studio/sanitize-svg.js';

describe('viewer SVG diagram sanitizer', () => {
  // case: S-381.6
  it('strips scripts, event handlers, external href/xlink:href, unsafe foreignObject tags, and CSS url beacons', () => {
    const dirty = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)">',
      '<script>alert(2)</script>',
      '<style>.x{background:url(https://attacker.example/pixel);fill:url(#safe-grad)}</style>',
      '<a href="javascript:alert(3)"><text>Click</text></a>',
      '<use xlink:href="https://attacker.example/evil.svg#x"/>',
      '<use href="#local-marker"/>',
      '<foreignObject width="10" height="10"><div>ok</div><img src="https://attacker.example/beacon"/><iframe src="https://evil.example"></iframe></foreignObject>',
      '<g onclick="steal()"><rect width="10" height="10"/></g>',
      '</svg>',
    ].join('');

    const clean = sanitizeDiagramSvg(dirty);
    expect(clean).not.toMatch(/<script/i);
    expect(clean).not.toMatch(/<iframe/i);
    expect(clean).not.toMatch(/<img/i);
    expect(clean).not.toMatch(/onload|onclick|javascript:/i);
    expect(clean).not.toContain('attacker.example');
    expect(clean).toContain('#local-marker');
    expect(clean).toContain('url(#safe-grad)');
    expect(clean).toContain('<rect');
    expect(clean).not.toContain('evil.svg');
  });

  it('strips custom-prefix XLink, image/feImage, CSS @import and escaped url(), xml:base, and non-allowlisted foreignObject tags', () => {
    const dirty = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink" xmlns:xlink="http://www.w3.org/1999/xlink" xml:base="https://attacker.example/">',
      '<use x:href="javascript:alert(1)"/>',
      '<use xlink:href="https://attacker.example/evil.svg#y"/>',
      '<image href="https://attacker.example/img.png" width="10" height="10"/>',
      '<filter id="f"><feImage href="https://attacker.example/fe.png"/></filter>',
      '<style>@import url(https://attacker.example/evil.css); .a{background:\\75\\72\\6c(https://attacker.example/esc);fill:url(#ok_1-a)}</style>',
      '<foreignObject width="20" height="20"><p>safe</p><style>body{display:none}</style><video src="https://attacker.example/v.mp4"></video></foreignObject>',
      '</svg>',
    ].join('');

    const clean = sanitizeDiagramSvg(dirty);
    expect(clean).not.toMatch(/xml:base/i);
    expect(clean).not.toMatch(/<image/i);
    expect(clean).not.toMatch(/<feImage/i);
    expect(clean).not.toMatch(/<use\b/i);
    expect(clean).not.toMatch(/@import/i);
    expect(clean).not.toMatch(/<video/i);
    expect(clean).not.toMatch(/attacker\.example/i);
    expect(clean).not.toMatch(/javascript:/i);
    expect(clean).toContain('<p>safe</p>');
    expect(clean).toContain('url(#ok_1-a)');
    expect(clean).not.toMatch(/<foreignObject[^>]*>[\s\S]*<style/i);
  });

  it('fails closed when DOMParser is unavailable', () => {
    const originalDomParser = globalThis.DOMParser;
    try {
      Object.defineProperty(globalThis, 'DOMParser', { value: undefined, configurable: true });
      expect(sanitizeDiagramSvg('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>')).toBe('');
    } finally {
      Object.defineProperty(globalThis, 'DOMParser', { value: originalDomParser, configurable: true });
    }
  });

  // case: S-381.6
  it('rejects DOCTYPE/ENTITY and non-SVG payloads', () => {
    expect(sanitizeDiagramSvg('<!DOCTYPE svg [<!ENTITY x "y">]><svg/>')).toBe('');
    expect(sanitizeDiagramSvg('<html><body>hi</body></html>')).toBe('');
    expect(sanitizeDiagramSvg('')).toBe('');
  });

  // case: S-381.6
  it('sanitizes download filenames', () => {
    expect(sanitizeDownloadFilename('../../evil/report?.pdf')).toBe('.._.._evil_report_.pdf'.replace(/^\.+/, ''));
    expect(sanitizeDownloadFilename('architecture-v1.zip')).toBe('architecture-v1.zip');
  });
});
