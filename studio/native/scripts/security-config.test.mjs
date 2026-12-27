import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const capabilitiesDir = new URL('../src-tauri/capabilities/', import.meta.url).pathname;
const tauriConfPath = new URL('../src-tauri/tauri.conf.json', import.meta.url);
const launcherHtmlPath = new URL('../launcher/index.html', import.meta.url);
const libRsPath = new URL('../src-tauri/src/lib.rs', import.meta.url);

const FORBIDDEN_REMOTE_PATTERNS = ['https://*/*', 'http://*/*', '*://*'];
const FORBIDDEN_PERMISSIONS = ['core:default', 'opener:default'];

function readCapability(fileName) {
  return JSON.parse(readFileSync(join(capabilitiesDir, fileName), 'utf8'));
}

// case: S-411.4
test('capabilities split local launcher and loopback origins with zero wildcard HTTPS access', () => {
  const files = readdirSync(capabilitiesDir).filter((name) => name.endsWith('.json')).sort();
  assert.deepEqual(files, ['default.json', 'loopback.json']);

  for (const fileName of files) {
    const cap = readCapability(fileName);
    assert.deepEqual(cap.windows, ['main']);

    for (const remoteUrl of cap.remote?.urls ?? []) {
      assert.ok(
        !FORBIDDEN_REMOTE_PATTERNS.includes(remoteUrl),
        `${fileName} must not allow wildcard remote URL: ${remoteUrl}`,
      );
    }

    for (const perm of cap.permissions ?? []) {
      const id = typeof perm === 'string' ? perm : perm.identifier;
      assert.ok(
        !FORBIDDEN_PERMISSIONS.includes(id),
        `${fileName} must not grant overly broad permission: ${id}`,
      );
    }
  }

  const defaultCap = readCapability('default.json');
  assert.equal(defaultCap.identifier, 'default');
  assert.equal(defaultCap.local, true);
  assert.equal(defaultCap.remote, undefined);
  assert.deepEqual(defaultCap.permissions, [
    {
      identifier: 'opener:allow-open-url',
      allow: [{ url: 'https://*' }, { url: 'http://*' }],
    },
  ]);

  const loopbackCap = readCapability('loopback.json');
  assert.equal(loopbackCap.identifier, 'loopback-studio');
  assert.equal(loopbackCap.local, false);
  assert.deepEqual(loopbackCap.remote?.urls, [
    'http://localhost:*/*',
    'http://127.0.0.1:*/*',
  ]);
  assert.deepEqual(loopbackCap.permissions, [
    {
      identifier: 'opener:allow-open-url',
      allow: [{ url: 'https://*' }, { url: 'http://*' }],
    },
  ]);
});

// case: S-411.4
test('tauri.conf.json sets a restrictive CSP compatible with launcher/index.html', () => {
  const tauriConf = JSON.parse(readFileSync(tauriConfPath, 'utf8'));
  const csp = tauriConf.app?.security?.csp;
  assert.equal(typeof csp, 'string', 'app.security.csp must be a non-null string');
  assert.doesNotMatch(csp, /'unsafe-inline'|'unsafe-eval'/);

  for (const directive of [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ]) {
    assert.ok(csp.includes(directive), `CSP must include: ${directive}`);
  }
  assert.match(csp, /connect-src [^;]*\bipc:/);
  assert.match(csp, /connect-src [^;]*http:\/\/ipc\.localhost\b/);

  const html = readFileSync(launcherHtmlPath, 'utf8');
  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  for (const [, attrs, body] of scriptTags) {
    assert.match(attrs, /\bsrc=["']\.\//i, 'launcher scripts must load from local relative src');
    assert.equal(body.trim(), '', 'launcher must not contain inline script bodies');
  }
  assert.doesNotMatch(html, /\sstyle=/i, 'launcher must not use inline style attributes');
  assert.doesNotMatch(html, /\son[a-z]+=/i, 'launcher must not use inline event handlers');
});

// case: S-411.4
test('lib.rs registers on_navigation guard and preserves graceful openExternal fallback', () => {
  const libRs = readFileSync(libRsPath, 'utf8');
  assert.match(libRs, /pub fn is_allowed_navigation_url\(url: &tauri::Url\) -> bool/);
  assert.match(libRs, /\.on_navigation\(is_allowed_navigation_url\)/);
  assert.match(libRs, /url\.has_host\(\) && url\.username\(\)\.is_empty\(\) && url\.password\(\)\.is_none\(\)/);
  assert.match(libRs, /Promise\.resolve\(opener\.openUrl\(parsed\.toString\(\)\)\)\.catch\(/);
});
