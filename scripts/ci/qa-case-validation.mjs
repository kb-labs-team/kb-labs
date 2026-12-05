#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseQACatalog } from '../../plugins/qa/src/core/cases/catalog.ts';
import { scanQACaseClaims } from '../../plugins/qa/src/core/cases/claims.ts';
import { validateReleaseCaseClaims } from '../../plugins/qa/src/core/cases/release-claim-baseline.ts';

const root = process.cwd();
const catalog = parseQACatalog(resolve(root, 'docs/qa/scenarios'));
const claims = scanQACaseClaims(root, catalog.cases);
const diagnostics = [
  ...catalog.diagnostics,
  ...claims.diagnostics,
  ...validateReleaseCaseClaims(catalog.cases, claims.claims),
];
const result = {
  schema: 'kb.qa-case-validation/v1',
  valid: diagnostics.length === 0,
  cases: catalog.cases.length,
  claims: claims.claims.length,
  diagnostics,
};
process.stdout.write(`${JSON.stringify(result)}\n`);
if (!result.valid) process.exitCode = 1;
