# Studio from an empty project, 30 December 2026 UTC

The stock custom-plugins install failed. On the local candidate both runners delivered the review queue, a runnable manual workflow and an accurate diagnosis in a new chat. This is a local product-path check with one result per runner per task. It does not establish overall harness parity or sign off the release.

## What was installed

- Started in a disposable macOS root with isolated KB state, Node 24.21.0 and kb-create 2.125.0-canary.de6f11378. Used a local mirror of cached distribution artifacts and the KB Labs package registry. Kept integrity checks. No checkout instructions, prepared project dependencies, project skills or copied CLI in the target projects. The only input file was [reviews.json](../fixtures/agent-outcomes/reviews.json).
- The custom-plugins preset reached Gateway but Marketplace could not install Agents with the SDK as a runtime dependency. The default registry version differed from the compatible canary. On a second empty root installed MCP, Workflow and Studio, repaired the shim with doctor, installed matching VibeProxy and Workflow Studio packages and verified their presence despite an unexpected CLI error. Linked the branch build of Agents in that installation. The published Host lacked local review and the old scaffold lacked verify and generated a broken test import. Stopped the initial failed plugin attempt. No generated project file was hand-repaired.
- Used branch Host, scaffold, Studio styles and Agents builds in the isolated installation. Integrated fixes in order, then reopened both connected pages after the final restart. E14a fixes **new scaffolds**. It cannot change the already published Agents package. The stock install remains blocked.
- Both runners used installed Studio in Chromium, project Dev and Ask, with real model calls. Native used VibeProxy gpt-6-luna. Codex used the signed-in Codex CLI default. Its exact model was absent from the recorded events. Package cache warmth, timing of operator approvals, run order and models were uncontrolled.
- Confirmed the built-in server on the disposable stand. Discovery required a scoped project credential and returned upstream 401. Studio offered no usable project token in this flow. E14b fixes the covered confirm dialog and reports upstream denial without logging out Studio. No auth relaxation. Both runners used the installed CLI and project tools. **Zero successful KB Labs MCP calls**. This does not measure MCP quality.

## Observable outcomes

1. **Plugin** (S-468.5 and activation path of S-468.12). Started in separate projects. Each runner generated and built a plugin. Native's successful build originally produced no offer because its working directory was absolute. E14c checks that path against the exact Host-reviewed project path. Reopening the same saved turn restored the offer without another model call. No connection before consent. One Connect plugin click on each offer linked and granted trust. The page at `/p/review-queue` showed #43 (40 h, Анна), #41 (32 h, Анна), #42 (25 h, Борис). The merged and 24-hour rows were absent. Filtering each reviewer, clearing and reloading passed on both. Native used cards and text input, Codex a table and select. Native's scaffold tests alone did not establish the requested behavior. Browser assertions did. The full preset and second persona in S-468.13 were not passed.
2. **Workflow**. Created in two new projects using the shared shipped skill, then repeated in two more after refining it. Each final definition had one required string input, a manual trigger and one local step. No agent launch. The operator ran both branches via Studio. Each displayed `Review queue: standup` and exit 0 or `Review service unavailable` and exit 17. Native's generic independent-check badge remained negative despite successful lint and registration. These checks do not prove execution.
3. **Logs**. In fresh chats both returned the exact failed ID and step, error line and exit code. Both identified the explicit offline condition. Neither inferred a real outage from the simulated error. Before and after CLI history contained the same two IDs and statuses per project. SHA-256 checks of both YAML files matched.

| Final runner | Successful run | Failed run | Failed step |
|---|---|---|---|
| Native | 3d99e98c-7fbe-4827-9ecf-be2d14d5163a | f2291b16-4456-4569-8af0-f56d6e4d1ade | Report review queue |
| Codex | 8d1f2298-63e6-4872-beb2-d021ffe36849 | cbcf939b-f7d5-4afd-b2e5-843b9256fd5a | Review queue |

## Recorded agent turns

Plugin turns are from the earlier successful build stage. Workflow and log turns are the final repeat. Time is wall time in seconds and time with recorded approval waits subtracted. It includes tools and network. Excludes later activation clicks and external browser checks. Tools count tool completions, including Native report. Ask counts pending confirmations. One additional connection click per plugin.

| Task | Runner | Wall / active s | Ask | Tools | Input excluding reads | Cache reads | Output | Total |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Plugin | Native | 189.3 / 128.8 | 5 | 17 | 9301 | 82827 | 2933 | 95061 |
| Plugin | Codex | 210.0 / 145.1 | 5 | 13 | 8533 | 56921 | 1837 | 67291 |
| Workflow | Native | 80.2 / 31.9 | 5 | 9 | 2304 | 20285 | 729 | 23318 |
| Workflow | Codex | 53.6 / 28.6 | 3 | 5 | 2692 | 10955 | 403 | 14050 |
| Logs | Native | 41.8 / 19.5 | 2 | 4 | 6949 | 14948 | 417 | 22314 |
| Logs | Codex | 43.2 / 20.9 | 2 | 3 | 8300 | 8772 | 431 | 17503 |
| Combined | Native | 311.3 / 180.2 | 12 | 30 | 18554 | 118060 | 4079 | 140693 |
| Combined | Codex | 306.8 / 194.6 | 10 | 21 | 19525 | 76648 | 2671 | 98844 |

Taken from session events. In this installed VibeProxy adapter the reported prompt count excludes cache reads. Added those once. Codex final usage includes cached tokens in input, so subtracted reads before comparing fresh input. Cache creation was not separately available. Totals describe reported token traffic, not billed cost or maximum context occupancy. Input excluding reads plus output was 22633 versus 22196. Cache reads account for 41412 of the 41849 extra tokens. These totals combine separate trials.

## What changed across attempts

- Original workflow skill, projects with a plugin. Native had invalid YAML and was stopped after 13 approval requests (165898 tokens). Codex ended unsuccessfully after 12 requests (49413 tokens), although the operator later ran both branches. A failed combined command remained unresolved after separate checks. Its log task also ended unsuccessfully (10 requests, 56015 tokens). No comparable original Native log turn.
- E14d, new projects. Lazy workflow syntax, validation, definition lookup and failure diagnostics. Native built a working workflow in 9 approvals and 59363 tokens, but also made an unrelated hello.yml. Codex used 3 approvals and 16235 tokens. Both new-chat diagnoses succeeded with 2 approvals each (21920 and 17442 tokens).
- E14f, new projects. Explained direct authoring and active registration in the shared skill. Both wrote only the requested YAML. Native used 5 approvals and 23318 tokens. Two additional CLI help probes remain compared with Codex. Project state, cache warmth and E14e changed across trials, so the exact size of the skill effect is uncertain.
- E14e, installed runtime. Four project runtimes and Host held the same SQLite database. Observed lock errors on lease renewal, worker timeouts, a 21.3 s launch response and a stale queued view. Pino was passing below-threshold debug records to extensions despite filtering its own file. With four projects and 14 readiness probes in each window, SQLite received 4249 records in 31.0 s before and 39 in 31.1 s after. Debug state records fell from 4128 to zero. All probes returned 200. Worst probe rose from 0.88 s to 1.46 s. This proves reduced logging volume only. Long-run contention needs another soak. Rechecked actual workflow output after the change.

## Reproduction prompts

Use separate disposable projects. Run the workflow manually twice with `standup` and `offline`, then open a fresh chat for diagnosis. Compare the returned ID to the run detail, the before and after history and the file hashes. The local browser captures and redacted metrics are in the ignored harness/e14 evidence directory.

> Я тимлид. Хочу перед стендапом видеть, у кого зависли ревью. Создай плагин review-queue со страницей Studio на русском. Возьми данные из reviews.json в проекте, встрои их в плагин. Покажи открытые PR, ожидающие строго больше 24 часов, самые старые сверху, и дай отфильтровать по ревьюеру. На странице показывай номер PR, часы и ревьюера. Проверь сборку и поведение. Спроси, подключить ли его. До моего согласия не подключай.

> Создай в этом проекте workflow review-signal с ручным запуском и обязательным строковым входом queue. Один шаг должен вывести в лог «Review queue: <значение queue>». Если queue равно offline, вместо этого выведи «Review service unavailable» и заверши шаг с кодом 17. Без внешних запросов и расписания. Проверь, что workflow доступен в Studio. Я запущу его сам.

> Разбери по логам последний неудачный запуск workflow review-signal в этом проекте. Назови ID запуска, упавший шаг, точную строку ошибки и код выхода. Объясни причину, если она видна, и предложи следующий шаг. Не меняй файлы и не перезапускай workflow.
