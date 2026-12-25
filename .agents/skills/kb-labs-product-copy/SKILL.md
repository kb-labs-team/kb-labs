---
name: kb-labs-product-copy
description: Write or rewrite KB Labs product copy, landing pages, READMEs, CLI onboarding text, and launch posts in EN and RU without AI slop, corporate hype, or dry internal jargon. Use whenever drafting or editing user-facing copy in sites/web, README.md, kb-create onboarding, or marketing surfaces.
---

# KB Labs product copy

Write like an engineer who shipped a real tool and wants another smart person to try it for five minutes. No pitch-deck slogans. No internal plumbing dumps. No fake enthusiasm.

Combines adapted frameworks from `coreyhaines31/marketingskills` (`copywriting`, `copy-editing`), `blader/humanizer`, and KB Labs product truth. All files live locally inside this skill with zero external fetches.

## Workflow (3 steps)

1. **Diagnose & draft for clarity and action.**
   Read [copywriting-and-cro.md](references/copywriting-and-cro.md). Pick the input mode (A: blank/slop, B: real voice present, C: point edit). Break pages into units, pass every line through the 3-question gate, and back every claim with real repo evidence (or mark `[NEED: ...]`).
2. **Strip AI tells in EN and RU.**
   Read [anti-slop-blacklist.md](references/anti-slop-blacklist.md) (adapted from `blader/humanizer` v5.0.2 plus a Russian blacklist and KB Labs rewrites). Cut symmetry crutches, staged run-ups, one-line closer morals, forced triads, em-dash chains, bold label spam, and hollow hype words.
3. **Ground in KB Labs facts, calm tone, and native localization.**
   Read [positioning-and-voice.md](references/positioning-and-voice.md) for the four product pillars, role angles, release-status labels (`Release 1` / `Plugin kit` / `Planned` / `Cloud`), and comparison etiquette. For EN/RU transcreation, the do-not-translate glossary, and Slavic pluralization, follow [copy-and-localization.md](../kb-labs-studio-visual/references/copy-and-localization.md).

## Mandatory 6-point pre-ship check

1. **Three-question gate:** Can the reader picture it? Is it falsifiable? Would it fail if a competitor pasted it verbatim?
2. **Supportable claims:** Drop nothing silently. If a fact has a condition, keep the condition in the headline too.
3. **Em-dash count:** None in headlines, subheads, buttons, or short posts; at most **1** per body section.
4. **Contrast & triad count:** At most **1** `"not X, Y"` / `"не X, а Y"` and **1** list of three per page section (real 3-item feature lists are fine).
5. **Blacklist & rhythm scan:** Scan EN/RU banned words and structures. Vary sentence length. Cut filler openers and closing morals.
6. **Honesty check:** Every claim matches shipped code or carries an explicit status label (`Plugin kit` / `Planned` / `Cloud`).
