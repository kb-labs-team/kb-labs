import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ackRuSourceHash, computeScenarioDocDigest, parseScenarioFile, runDocsCaseSync } from './docs-case-sync.mjs';

function makeTempRepo() {
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), 'kb-docs-case-sync-'));
  const docsDir = path.join(repoRoot, 'sites/web/apps/docs');
  mkdirSync(path.join(repoRoot, 'docs/qa/scenarios'), { recursive: true });
  mkdirSync(path.join(repoRoot, 'plugins/agents'), { recursive: true });
  mkdirSync(path.join(docsDir, 'content/en/use'), { recursive: true });
  mkdirSync(path.join(docsDir, 'content/ru/use'), { recursive: true });
  mkdirSync(path.join(docsDir, 'generated'), { recursive: true });

  writeFileSync(
    path.join(repoRoot, 'plugins/agents/package.json'),
    JSON.stringify({ name: '@kb-labs/agents', version: '1.0.0' }),
  );
  writeFileSync(path.join(repoRoot, 'plugins/agents/README.md'), '# Agents\n');

  writeFileSync(
    path.join(docsDir, 'sitemap.config.json'),
    JSON.stringify({
      version: '2.0',
      sections: [
        {
          id: 'use',
          tab: 'use',
          pages: [
            {
              slug: 'use/quick-start',
              type: 'hybrid',
              translation: 'required',
              owners: ['tools/kb-create/**'],
              caseRefs: ['S-040'],
            },
          ],
        },
      ],
    }, null, 2),
  );

  writeFileSync(
    path.join(docsDir, 'content/en/use/quick-start.mdx'),
    `---\ntitle: "Quick Start"\ndescription: "Install locally"\nupdatedAt: "2027-01-02"\ncaseRefs: ["S-040"]\n---\n\nRun \`kb-create\`.\n`,
  );
  writeFileSync(
    path.join(docsDir, 'content/ru/use/quick-start.mdx'),
    `---\ntitle: "Быстрый старт"\ndescription: "Локальная установка"\nupdatedAt: "2027-01-02"\nsourceHash: "000000000000"\ncaseRefs: ["S-040"]\n---\n\nЗапустите \`kb-create\`.\n`,
  );

  return { repoRoot, docsDir };
}

test('docs-case-sync propagates doc_targets, ignores planned_steps in digest, and detects expectation drift', () => {
  const { repoRoot, docsDir } = makeTempRepo();
  try {
    writeFileSync(
      path.join(repoRoot, 'docs/qa/scenarios/S-040-install.md'),
      `---\nid: S-040\ntitle: Install\npersona: dev\narea: install\npriority: P0\nstatus: active\nrelease: true\nmodes: [local]\nsurfaces: [cli]\ndoc_targets: [use/quick-start, plugins/agents/README.md]\nplanned_steps: [S-040.2]\n---\n\n## Steps\n| # | Action | Expected |\n|---|---|---|\n| S-040.1 | Run kb-create | Host is healthy |\n| S-040.2 | WIP future step | Future behavior |\n`,
    );

    const writeRes = runDocsCaseSync({ repoRoot, docsDir, write: true });
    assert.equal(writeRes.ok, true);
    assert.equal(writeRes.entryCount, 2);

    const checkRes = runDocsCaseSync({ repoRoot, docsDir, write: false });
    assert.equal(checkRes.ok, true);

    // Editing a planned_steps row must NOT break the live doc ledger
    writeFileSync(
      path.join(repoRoot, 'docs/qa/scenarios/S-040-install.md'),
      `---\nid: S-040\ntitle: Install\npersona: dev\narea: install\npriority: P0\nstatus: active\nrelease: true\nmodes: [local]\nsurfaces: [cli]\ndoc_targets: [use/quick-start, plugins/agents/README.md]\nplanned_steps: [S-040.2]\n---\n\n## Steps\n| # | Action | Expected |\n|---|---|---|\n| S-040.1 | Run kb-create | Host is healthy |\n| S-040.2 | Edited WIP action | Edited WIP expectation |\n`,
    );
    assert.equal(runDocsCaseSync({ repoRoot, docsDir, write: false }).ok, true);

    // Editing an active step MUST trigger a ledger staleness error
    writeFileSync(
      path.join(repoRoot, 'docs/qa/scenarios/S-040-install.md'),
      `---\nid: S-040\ntitle: Install\npersona: dev\narea: install\npriority: P0\nstatus: active\nrelease: true\nmodes: [local]\nsurfaces: [cli]\ndoc_targets: [use/quick-start, plugins/agents/README.md]\nplanned_steps: [S-040.2]\n---\n\n## Steps\n| # | Action | Expected |\n|---|---|---|\n| S-040.1 | Run kb-create --preset ai-control-plane | Studio opens |\n| S-040.2 | Edited WIP action | Edited WIP expectation |\n`,
    );
    const staleRes = runDocsCaseSync({ repoRoot, docsDir, write: false });
    assert.equal(staleRes.ok, false);
    assert.ok(staleRes.issues.some((i) => i.message.includes('Product case truth changed for "use/quick-start" <- S-040')));
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

test('docs-case-sync rejects historical scenario references and ackRuSourceHash stamps RU hash', () => {
  const { repoRoot, docsDir } = makeTempRepo();
  try {
    writeFileSync(
      path.join(repoRoot, 'docs/qa/scenarios/S-040-old.md'),
      `---\nid: S-040\ntitle: Old\npersona: dev\narea: install\npriority: P1\nstatus: historical\nrelease: false\nsuperseded_by: S-041\nmodes: [local]\nsurfaces: [cli]\n---\n`,
    );
    const res = runDocsCaseSync({ repoRoot, docsDir, write: false });
    assert.equal(res.ok, false);
    assert.ok(res.issues.some((i) => i.message.includes('References historical scenario "S-040" (use superseding case "S-041")')));

    const stamped = ackRuSourceHash({ docsDir, slug: 'use/quick-start' });
    assert.match(stamped, /^[a-f0-9]{12}$/);
    const ruText = readFileSync(path.join(docsDir, 'content/ru/use/quick-start.mdx'), 'utf8');
    assert.ok(ruText.includes(`sourceHash: "${stamped}"`));

    const parsed = parseScenarioFile(path.join(repoRoot, 'docs/qa/scenarios/S-040-old.md'));
    assert.equal(computeScenarioDocDigest(parsed).length, 20);
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

test('docs-case-sync blocks wrong-case hijack on S-### collision/renumber and auto-migrates to renumbered topic', () => {
  const { repoRoot, docsDir } = makeTempRepo();
  try {
    // Initial branch state: use/quick-start is bound to S-040-install
    writeFileSync(
      path.join(repoRoot, 'docs/qa/scenarios/S-040-install.md'),
      `---\nid: S-040\ntitle: Install\npersona: dev\narea: install\npriority: P0\nstatus: active\nrelease: true\nmodes: [local]\nsurfaces: [cli]\n---\n\n## Steps\n| # | Action | Expected |\n|---|---|---|\n| S-040.1 | Run kb-create | Host is healthy |\n`,
    );
    assert.equal(runDocsCaseSync({ repoRoot, docsDir, write: true }).ok, true);

    // 1. Duplicate S-040 on disk after merging two branches -> hard fail
    writeFileSync(
      path.join(repoRoot, 'docs/qa/scenarios/S-040-billing-quotas.md'),
      `---\nid: S-040\ntitle: Billing Quotas\npersona: admin\narea: quotas\npriority: P1\nstatus: active\nrelease: false\nmodes: [secured]\nsurfaces: [rest]\n---\n\n## Steps\n| # | Action | Expected |\n|---|---|---|\n| S-040.1 | GET /quotas | Returns 200 |\n`,
    );
    const dupRes = runDocsCaseSync({ repoRoot, docsDir, write: false });
    assert.equal(dupRes.ok, false);
    assert.ok(dupRes.issues.some((i) => i.message.includes('Duplicate scenario ID "S-040"')));

    // 2. Rebase renumber: S-040 was taken by billing-quotas on master, so install was renamed to S-041-install.md,
    //    while quick-start.mdx & sitemap still carry stale caseRefs: ["S-040"]!
    rmSync(path.join(repoRoot, 'docs/qa/scenarios/S-040-install.md'));
    writeFileSync(
      path.join(repoRoot, 'docs/qa/scenarios/S-041-install.md'),
      `---\nid: S-041\ntitle: Install\npersona: dev\narea: install\npriority: P0\nstatus: active\nrelease: true\nmodes: [local]\nsurfaces: [cli]\ndoc_targets: [use/quick-start]\n---\n\n## Steps\n| # | Action | Expected |\n|---|---|---|\n| S-041.1 | Run kb-create | Host is healthy |\n`,
    );

    // --check MUST reject the hijack and point to S-041-install.md
    const hijackCheck = runDocsCaseSync({ repoRoot, docsDir, write: false });
    assert.equal(hijackCheck.ok, false);
    assert.ok(
      hijackCheck.issues.some(
        (i) => i.message.includes('Case ID collision/hijack on "use/quick-start"') && i.message.includes('S-041'),
      ),
    );

    // --write MUST auto-migrate use/quick-start from S-040 -> S-041 instead of binding to S-040-billing-quotas!
    const migrateRes = runDocsCaseSync({ repoRoot, docsDir, write: true });
    assert.equal(migrateRes.ok, true);
    assert.equal(migrateRes.migrations.length, 1);
    assert.equal(migrateRes.migrations[0].fromId, 'S-040');
    assert.equal(migrateRes.migrations[0].toId, 'S-041');

    const updatedEn = readFileSync(path.join(docsDir, 'content/en/use/quick-start.mdx'), 'utf8');
    assert.ok(updatedEn.includes('caseRefs: ["S-041"]'));
    assert.ok(!updatedEn.includes('S-040'));
    const ledger = JSON.parse(readFileSync(path.join(docsDir, 'generated/doc-case-ledger.json'), 'utf8'));
    assert.ok(ledger.entries['use/quick-start::S-041']?.startsWith('install@'));
    assert.equal(ledger.entries['use/quick-start::S-040'], undefined);

    // 3. Closed doc_targets guard even WITHOUT any prior ledger entry:
    //    If S-040-billing-quotas explicitly declares doc_targets: [], quick-start cannot accidentally claim S-040.
    rmSync(path.join(docsDir, 'generated/doc-case-ledger.json'));
    writeFileSync(
      path.join(repoRoot, 'docs/qa/scenarios/S-040-billing-quotas.md'),
      `---\nid: S-040\ntitle: Billing Quotas\npersona: admin\narea: quotas\npriority: P1\nstatus: active\nrelease: false\nmodes: [secured]\nsurfaces: [rest]\ndoc_targets: []\n---\n`,
    );
    writeFileSync(
      path.join(docsDir, 'content/en/use/quick-start.mdx'),
      updatedEn.replace('caseRefs: ["S-041"]', 'caseRefs: ["S-040", "S-041"]'),
    );
    const closedGuard = runDocsCaseSync({ repoRoot, docsDir, write: true });
    assert.equal(closedGuard.ok, false);
    assert.ok(closedGuard.issues.some((i) => i.message.includes('declares explicit doc_targets []')));
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

test('docs-case-sync rejects scalar doc_targets, replaces block-list caseRefs cleanly, and prunes removed doc_targets on --write', () => {
  const { repoRoot, docsDir } = makeTempRepo();
  try {
    // Unbracketed scalar doc_targets: use/quick-start must fail loudly instead of parsing as []
    writeFileSync(
      path.join(repoRoot, 'docs/qa/scenarios/S-040-install.md'),
      `---\n# comment in frontmatter\nid: S-040\ntitle: Install\npersona: dev\narea: install\npriority: P0\nstatus: active\nrelease: true\nmodes: [local]\nsurfaces: [cli]\ndoc_targets: use/quick-start\n---\n`,
    );
    const scalarRes = runDocsCaseSync({ repoRoot, docsDir, write: false });
    assert.equal(scalarRes.ok, false);
    assert.ok(scalarRes.issues.some((i) => i.message.includes('Invalid YAML list syntax for "doc_targets"')));

    // Valid block-list doc_targets + multi-line block-list caseRefs in MDX
    writeFileSync(
      path.join(docsDir, 'content/en/use/quick-start.mdx'),
      `---\ntitle: "Quick Start"\ndescription: "Install locally"\nupdatedAt: "2027-01-02"\ncaseRefs:\n  - "S-040"\n---\n\nRun \`kb-create\`.\n`,
    );
    writeFileSync(
      path.join(repoRoot, 'docs/qa/scenarios/S-040-install.md'),
      `---\nid: S-040\ntitle: Install\npersona: dev\narea: install\npriority: P0\nstatus: active\nrelease: true\nmodes: [local]\nsurfaces: [cli]\ndoc_targets:\n  # comment inside block list\n  - use/quick-start\n  - plugins/agents/README.md\n---\n\n## Steps\n| # | Action | Expected |\n|---|---|---|\n| S-040.1 | Run kb-create | Host is healthy |\n`,
    );
    assert.equal(runDocsCaseSync({ repoRoot, docsDir, write: true }).ok, true);
    const normalizedEn = readFileSync(path.join(docsDir, 'content/en/use/quick-start.mdx'), 'utf8');
    assert.equal((normalizedEn.match(/^caseRefs:/gm) ?? []).length, 1);

    // Removing use/quick-start from S-040 doc_targets and running --write prunes S-040 from quick-start cleanly
    writeFileSync(
      path.join(repoRoot, 'docs/qa/scenarios/S-040-install.md'),
      `---\nid: S-040\ntitle: Install\npersona: dev\narea: install\npriority: P0\nstatus: active\nrelease: true\nmodes: [local]\nsurfaces: [cli]\ndoc_targets: [plugins/agents/README.md]\n---\n\n## Steps\n| # | Action | Expected |\n|---|---|---|\n| S-040.1 | Run kb-create | Host is healthy |\n`,
    );
    const prunedRes = runDocsCaseSync({ repoRoot, docsDir, write: true });
    assert.equal(prunedRes.ok, true);
    const prunedEn = readFileSync(path.join(docsDir, 'content/en/use/quick-start.mdx'), 'utf8');
    assert.ok(prunedEn.includes('caseRefs: []'));
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});
