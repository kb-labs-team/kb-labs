# Agent planning and permissions, 29 December 2026 UTC

The installed Native CLI produced three intended actions in two H18 trials. Both matched the numbered steps of the exact reviewed draft and left the three project files unchanged. Both plans awaited human approval. The older build also reported success twice, but stored table-of-contents links, risks and verification notes among the actions.

## E08 procedure

Use a fresh Python project with README.md, paint.py and check_palette.py. Ask the agent to plan how to preserve capitalization while trimming spaces. The request names no KB Labs package and says not to scan all packages. Use VibeProxy, gpt-6-luna with high reasoning, Plan, medium complexity and Ask. Do not approve the plan or run project code.

From `plugins/agents/eval`, use one new output directory per invocation under the checkout’s ignored `.kb/run-artifacts` tree.

```bash
python3 -B plan_scope.py "$INSTALLATION" "$OUTPUT"
```

The check compares the stored Markdown with the session draft and extracts numbered lines from the requested Steps section independently of the TypeScript parser. It checks the resulting actions by exact value and order. The project may receive a single generated plan under docs/plans/agents and session state under .kb. The script also checks for evidence of the project paths and documented check command, review, handoff and absence of delegation. Human inspection of the plans confirmed that they proposed removing lowercasing and adding a mixed-case example. The script cannot judge the correctness of arbitrary plans.

## Observations

| Build | Seconds | Main input | Main output | Reviews | JSON actions | Matches draft and steps |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| H15 control C | 51.37 | 25,800 | 1,483 | 1 | 11 | No |
| H16 | 51.00 | 18,813 | 1,359 | 1 | 8 | No |
| H17 | 34.30 | 17,338 | 766 | 1 | 9 | No |
| H18 first | 39.63 | 17,124 | 652 | 1 | 3 | Yes |
| H18 second | 59.32 | 27,689 | 1,113 | 2 | 3 | Yes |
| H15 control D | 56.01 | 25,854 | 1,564 | 1 | 13 | No |

Across the two controls and two H18 runs the main input fell from 51,654 to 44,813 tokens, output from 3,047 to 1,765 and elapsed time from 107.38 to 98.95 seconds. The second H18 run was slower than either control. It revised the draft after feedback. These are repeated measurements on one task. The usage totals exclude the separate plan evaluator. No claim about overall cost, Codex parity or Studio follows from this sample.

Two earlier H15 pilot runs exposed problems in the evaluator. In A the model review returned 1.00, final validation rejected the plan and the initial script failed on a null plan. In B the CLI produced a draft, which the script counted as an unexpected project file. B took 64.38 seconds and used 32,797 main input and 2,022 output tokens. Its 11 stored actions also failed the final step comparison. The table uses controls C and D with the documented generated file permitted. The two exact comparisons were added after inspecting the artifacts and replayed on all saved drafts, including the older Steps / Phases heading. This is diagnostic work on an observed failure.

## Changes retained

- H16 at `55b4e63161` makes the configured complexity select planning tools. A negated phrase about all packages no longer enables delegation. The active prompt drops example commands and repository hints tied to KB Labs.
- H17 at `72e5a0e434` uses the session draft for review and handoff. A new revision invalidates pending and past review. A failed turn cannot advertise the planned files as newly created.
- H18 at `c08fc5935e` shares a parser for execution sections across validation, plan generation and mapping. It removes the twenty-step cutoff, ignores fenced examples and rejects plans missing actionable items. A generator fixture previously relied on a check outside Steps for its only concrete command. It now includes concrete locations in Steps and checks every mapped action. A separate negative test keeps the previous vague actions and verifies rejection.
- H19 at `44c95cdcef` filters named tools and capabilities before dispatch. The prompt receives the same empty category set for disjoint lists. A separate HTTP MCP fixture at H15 recorded one remote invocation across decline, approval and revocation during approval, with zero risk model calls instead of three. These fixtures do not establish end-to-end authentication of a new Studio installation.
- H20 at `be212e9af4` retains a read-only SDK profile in either registration order, including under Full. The installed CLI repeated E08 after this change. Its draft had two matching actions, the checked revision, no approval and no source changes. The run lasted 33.60 seconds and used 16,860 main input and 546 output tokens. This additional check is outside the H15 and H18 pair totals.
