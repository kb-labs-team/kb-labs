const MAX_SVG_BYTES = 5 * 1024 * 1024;
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const SAFE_FRAGMENT_RE = /^#[A-Za-z0-9_.:-]+$/;

const FORBIDDEN_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'applet',
  'meta',
  'link',
  'base',
  'audio',
  'video',
  'source',
  'track',
  'canvas',
  'image',
  'feimage',
  'animate',
  'animatecolor',
  'animatemotion',
  'animatetransform',
  'set',
  'mpath',
  'discard',
  'handler',
  'listener',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'img',
  'a',
  'math',
]);

const ALLOWED_FOREIGN_OBJECT_TAGS = new Set([
  'div',
  'span',
  'p',
  'br',
  'b',
  'strong',
  'i',
  'em',
  'code',
  'pre',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
]);

const URL_LOCAL_ATTRS = new Set([
  'href',
  'src',
  'srcset',
  'poster',
  'action',
  'formaction',
  'ping',
  'data',
]);

function stripUnsafeCssUrls(css: string): string {
  const decoded = css
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (_match, hex: string) => {
      const codePoint = Number.parseInt(hex, 16);
      if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
        return '';
      }
      return String.fromCodePoint(codePoint);
    })
    .replace(/\\/g, '');
  const withoutImports = decoded.replace(/@import\b[\s\S]*?(?:;|$)/gi, '');
  return withoutImports.replace(/url\s*\(\s*([^)]*)\s*\)/gi, (_match, rawTarget: string) => {
    const cleaned = rawTarget.trim().replace(/^['"]|['"]$/g, '').trim();
    if (SAFE_FRAGMENT_RE.test(cleaned)) {
      return `url(${cleaned})`;
    }
    return 'none';
  });
}

function sanitizeElementAttributes(element: Element): void {
  for (const attr of Array.from(element.attributes)) {
    const lowerName = attr.name.toLowerCase();
    const localName = (attr.localName || attr.name).toLowerCase();
    if (lowerName.startsWith('on') || lowerName === 'srcdoc' || lowerName === 'xml:base' || localName === 'base') {
      element.removeAttributeNode(attr);
      continue;
    }
    if (lowerName === 'style' || localName === 'style') {
      element.setAttribute(attr.name, stripUnsafeCssUrls(attr.value));
      continue;
    }
    if (attr.namespaceURI === XLINK_NS || URL_LOCAL_ATTRS.has(localName)) {
      const val = attr.value.trim();
      if (!(localName === 'href' && SAFE_FRAGMENT_RE.test(val))) {
        element.removeAttributeNode(attr);
      }
    }
  }
}

function hasSafeFragmentHref(element: Element): boolean {
  for (const attr of Array.from(element.attributes)) {
    const localName = (attr.localName || attr.name).toLowerCase();
    if (localName === 'href' && SAFE_FRAGMENT_RE.test(attr.value.trim())) {
      return true;
    }
  }
  return false;
}

function sanitizeWithDomParser(rawSvg: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawSvg, 'image/svg+xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    return '';
  }
  const root = doc.documentElement;
  if (!root || root.localName.toLowerCase() !== 'svg') {
    return '';
  }

  const walk = (element: Element, insideForeignObject: boolean): void => {
    const nextForeignObject = insideForeignObject || element.localName.toLowerCase() === 'foreignobject';
    const children = Array.from(element.children);
    for (const child of children) {
      const tag = child.localName.toLowerCase();
      if (FORBIDDEN_TAGS.has(tag) || (nextForeignObject && !ALLOWED_FOREIGN_OBJECT_TAGS.has(tag))) {
        child.remove();
        continue;
      }
      if (tag === 'style') {
        child.textContent = stripUnsafeCssUrls(child.textContent ?? '');
      }
      sanitizeElementAttributes(child);
      if (tag === 'use' && !hasSafeFragmentHref(child)) {
        child.remove();
        continue;
      }
      walk(child, nextForeignObject);
    }
  };

  sanitizeElementAttributes(root);
  walk(root, false);
  return new XMLSerializer().serializeToString(root);
}

export function sanitizeDiagramSvg(rawSvg: string): string {
  if (!rawSvg || rawSvg.length > MAX_SVG_BYTES) {
    return '';
  }
  if (/<!(?:ENTITY|DOCTYPE)\b/i.test(rawSvg)) {
    return '';
  }
  if (typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') {
    return '';
  }
  return sanitizeWithDomParser(rawSvg);
}

export function sanitizeDownloadFilename(fileName: string): string {
  const cleaned = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned || 'download';
}
