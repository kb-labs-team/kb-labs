# Copywriting & Editing Frameworks (Adapted for KB Labs)

> Adapted from `coreyhaines31/marketingskills` (`copywriting` v2.4.1, `copy-editing` v2.2.5) and pruned for an open-source developer product (focus: clear reasons to install, real proof, zero SaaS fluff).

## 1. Diagnose the input first

| Mode | Input | What to do |
| --- | --- | --- |
| **A. Blank or slop** | A short ask or generic company-speak with no point of view | Build the argument from product facts. Never invent stats, user counts, or results. |
| **B. Real voice present** | A draft with an opinion or recognizable founder voice (rough execution is fine) | Keep their argument and vocabulary. Fix buried leads, vague lines, AI tells, and structure. |
| **C. Point edit** | "Fix this headline" / "Tighten this paragraph" | Edit only what was asked plus the minimum around it. Skip the Seven Sweeps. |

Read taste out of the draft: if the author writes "ship" or "stuff", do not upgrade them to "deploy" or "solutions". Revert edits that are merely different rather than measurably clearer.

## 2. Decompose, lock, and run the 3-question gate

Never rewrite a whole page in one blur. Split it into named units (eyebrow, H1, subhead, primary CTA, each section heading + body, proof caption). Draft 2–3 candidates per unit, fix the weakest flaw, lock it, then read the assembled page for flow.

Test every line with 3 questions:
1. **Can the reader picture it?** A real file, diff, port, or screen beats an abstraction.
2. **Can it be proven true or false?** Concrete facts beat decoration.
3. **Could another dev tool paste this exact sentence?** If yes, sharpen it from KB Labs facts or mark `[NEED: ...]`.

Ration punch. Most lines should be plain and declarative. Give a page 1–2 sharp moments (usually the hero and one proof block).

## 3. Supportable claims rule

Never smuggle an unsupported claim back in through:
- Dropping a condition from a headline (keep "Release 1 local mode" or "Plugin kit" right beside the claim).
- Stating an implication as a fact (e.g. "runs locally" does not mean "zero attack surface").
- Softening a missing stat into "trusted by many".
- Inventing credentials or benchmarks. If a metric is missing, write `[NEED: verified metric]` and note what unlocks it.

## 4. Above-the-fold & CTA rules

- **Eyebrow:** Use eyebrows in **two places only** — above the hero H1 (3–7 words naming category + audience) and on feature sections (naming the feature while the heading states the outcome). Stacking ALL-CAPS eyebrows over every section reads as a template.
- **Headline:** Clear over clever. Lead with what happens for the user or what pain ends.
- **Subhead:** 1–2 sentences adding concrete specifics (what tools work, where it runs, what you skip).
- **CTAs:** Verb + specific outcome (`Install locally`, `Download for macOS`, `Try browser demo`, `Copy MCP config`). Avoid `Submit`, `Learn more`, `Get started`.
- **Working destination:** Never ship a dead `#` placeholder or disabled button on a real page.

## 5. The Seven Sweeps (for Mode A & B full rewrites)

Run one focused pass at a time; re-check earlier passes when something changes:

1. **Clarity:** One idea per section. Cut ambiguous pronouns, insider jargon, and multi-clause sentences.
2. **Voice & Tone:** Consistent founder/peer-engineer register. No sudden jumps from casual to corporate.
3. **So What:** Ask *"so what?"* after every feature line until it reaches a real consequence for the reader's day.
4. **Prove It:** Place a concrete artifact next to claims (diff, manifest snippet, real command, screenshot, open-source file link).
5. **Specificity:** Replace vague adjectives with facts, counts, timeframes, or `[NEED: ...]`.
6. **Stakes / Emotion:** Name the real annoyance before the fix (agents touching `main`, rewriting LLM calls across 12 services, leaked `.env` keys) without exaggerating.
7. **Zero Risk:** Answer hesitation right next to the CTA (runs locally, zero `.kb/` written to your repo, no card/account, uninstalls cleanly in one command).

For high-stakes pages (home, launch posts, README), score the final draft 1–10 across 4 lenses (conversion writer, UX writer, skeptical senior dev, CTO) and revise the lowest score until every lens is ≥ 7.
