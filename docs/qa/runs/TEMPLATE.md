# Release Sign-Off — Founder Golden Path Scorecard

**Date:** YYYY-MM-DD  
**Version / Tag:** `vX.Y.Z-rc.N`  
**Commit SHA:** `<40-char SHA>`  
**Release Train ID:** `<trainId>`  
**Release Index Digest:** `sha256:...`  
**OS / Node:** macOS `<ver>` / Node `24.x`  
**CI Scorecard Artifact:** `<GitHub Actions run URL>`  

---

## 1. 90-Minute Founder Golden Path (Score 1–5)

Scoring rubric:
- **5** — Crisp, fast, proud to ship
- **4** — Solid, minor cosmetic roughness only
- **3** — Works, noticeable UX friction (log R1.1 follow-up)
- **2** — Confusing / degraded / workaround needed (**NO-GO**)
- **1** — Broken / data loss / blocker (**NO-GO**)

| # | Golden Path Scenario | Observable Check | Score (1–5) | Notes / Defect Link |
|---|---|---|---|---|
| 1 | Clean install on fresh macOS (`HOME` / clean dir) | Public `canary` channel, zero dev env vars | ☐ | |
| 2 | First 5 min in foreign git repo | `kb --help`, register project, no `.kb/` pollution | ☐ | |
| 3 | First workflow + history + logs | Starter YAML runs; output/logs visible in CLI & Studio | ☐ | |
| 4 | Install plugin from Marketplace | Install + CLI command + appears in Studio | ☐ | |
| 5 | Studio orientation & visual scan | Light/Dark, EN/RU, tablet/mobile, no empty flashes | ☐ | |
| 6 | Live Agent chat + approval + MCP | Real LLM key (no mock), tool approval works end-to-end | ☐ | |
| 7 | Real `N-1 → N` upgrade | Config, projects & plugins preserved after update | ☐ | |
| 8 | Rollback `N → N-1` | Clean rollback, healthy services, data intact | ☐ | |
| 9 | Fault recovery (`kb doctor`) | Broken config / killed daemon → ADR-0049 `hint` | ☐ | |
| 10 | Security sanity check | Missing creds fail cleanly; zero secrets in logs | ☐ | |

---

## 2. Independent AI UX & Adversarial Review (`kb-labs-product-ux-review`)

*Run by a separate agent with a fresh context and NO access to feature diffs — only the built RC candidate.*

| Lens | Rating (A–F) | Key Finding |
|---|---|---|
| 1. Orientation & IA | ☐ | |
| 2. Task Flow & Hierarchy | ☐ | |
| 3. State Honesty & Recovery | ☐ | |
| 4. Surface Hierarchy & Craft | ☐ | |
| 5. Cross-Viewport Parity | ☐ | |
| 6. Copy / Terminology / i18n | ☐ | |
| 7. Accessibility & Data Viz | ☐ | |

**Adversarial CLI / Error Pass:** ☐ PASS / ☐ FAIL — attach defect list below.

---

## 3. Hard `GO / NO-GO` Exit Criteria

- [ ] **3 consecutive green nightly runs** on the release commit (zero reruns).
- [ ] **100% PASS** across frozen `release: true` catalog (`kb-journey audit` reports `uncoveredReleaseSteps: 0`, `staleClaims: 0`, `unusedSteps: 0`, `duplicateYamlClaims: 0`).
- [ ] **Valid `kb.qa-case-run/v3` evidence** on Linux + macOS.
- [ ] **0 open P0/P1** defects from independent AI UX/adversarial review.
- [ ] **Founder Golden Path** complete with **zero scores of 1–2** (all `3`s logged for R1.1).

## Verdict: ☐ GO / ☐ NO-GO

### Defects Found

| ID | Scenario / Step | Priority | Description | Owning Test / Shard |
|---|---|---|---|---|
