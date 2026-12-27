import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  compareAgainstBaseline,
  loadUiKitCatalogNames,
  scanStudioSource,
  toCounts,
} from './check-no-shadow-ui-primitives.mjs';

const WORKSPACE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('loadUiKitCatalogNames reads live UI* components from catalog.generated.ts', () => {
  const names = loadUiKitCatalogNames(WORKSPACE_ROOT);
  assert.ok(names.size >= 50);
  assert.ok(names.has('UIButton'));
  assert.ok(names.has('UIInput'));
  assert.ok(names.has('UIModal'));
  assert.ok(names.has('UIText'));
});

test('detects vendor imports, raw HTML controls, hardcoded inline styles, and shadow UI primitives', () => {
  const catalog = new Set(['UIButton', 'UIModal', 'UIInputTextArea']);
  const source = [
    "import { Button } from 'antd';",
    "import { Search } from 'lucide-react';",
    'export function UIButton() {',
    "  return <button style={{ padding: '12px', color: '#fff' }}><textarea /></button>;",
    '}',
  ].join('\n');

  const findings = scanStudioSource(source, 'studio/app/src/components/CustomButton.tsx', catalog);
  const counts = toCounts(findings);
  assert.deepEqual(counts, {
    directUiVendorImports: 2,
    rawHtmlControls: 2,
    hardcodedInlineStyles: 2,
    shadowUiPrimitives: 2,
  });
});

test('allows domain compositions, token-based inline styles, and dynamic canvas transforms', () => {
  const catalog = new Set(['UIButton', 'UIModal']);
  const source = [
    "import { UIModal, UIButton } from '@kb-labs/studio-ui-kit';",
    'export function ApprovalModal() {',
    "  return <UIModal><div style={{ transform: 'translate(10px, 20px)', padding: 'var(--space-3)' }}><UIButton /></div></UIModal>;",
    '}',
  ].join('\n');

  const findings = scanStudioSource(source, 'plugins/ops/src/studio/ApprovalModal.tsx', catalog);
  assert.deepEqual(toCounts(findings), {
    directUiVendorImports: 0,
    rawHtmlControls: 0,
    hardcodedInlineStyles: 0,
    shadowUiPrimitives: 0,
  });
});

test('baseline allows inherited counts, rejects increases, and warns when debt shrinks', () => {
  const baseline = {
    'studio/app/src/A.tsx': { directUiVendorImports: 1, rawHtmlControls: 1, hardcodedInlineStyles: 0, shadowUiPrimitives: 0 },
    'studio/app/src/B.tsx': { directUiVendorImports: 0, rawHtmlControls: 2, hardcodedInlineStyles: 0, shadowUiPrimitives: 0 },
  };
  const observed = {
    'studio/app/src/A.tsx': {
      counts: { directUiVendorImports: 1, rawHtmlControls: 2, hardcodedInlineStyles: 0, shadowUiPrimitives: 0 },
      findings: { directUiVendorImports: [1], rawHtmlControls: [5, 9], hardcodedInlineStyles: [], shadowUiPrimitives: [] },
    },
    'studio/app/src/B.tsx': {
      counts: { directUiVendorImports: 0, rawHtmlControls: 1, hardcodedInlineStyles: 0, shadowUiPrimitives: 0 },
      findings: { directUiVendorImports: [], rawHtmlControls: [3], hardcodedInlineStyles: [], shadowUiPrimitives: [] },
    },
  };

  const issues = compareAgainstBaseline(observed, baseline);
  assert.equal(issues.length, 2);
  assert.equal(issues[0].file, 'studio/app/src/A.tsx');
  assert.equal(issues[0].severity, 'error');
  assert.equal(issues[0].line, 9);
  assert.equal(issues[1].file, 'studio/app/src/B.tsx');
  assert.equal(issues[1].severity, 'warning');
});
