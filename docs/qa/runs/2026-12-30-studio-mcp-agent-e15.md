# Studio and project MCP, 30 December 2026 UTC

Both agents delivered an activated plugin, a runnable workflow and accurate run IDs, times, output and exit codes. Neither completed the plugin in a single turn. Native required another request after the common continuation. The nine tasks do not establish parity across agent harnesses.

## Installation and access

The published Marketplace npm latest tag for Agents and Mind selected 2.121.0-canary.e5fdbd7c8 with an incompatible platform dependency. The canary tag selected 2.124.1-canary.de6f11378 for Agents, Mind and Workflow Studio. Exact caller versions take precedence. Preflight packaging now rejects platform dependencies in the runtime dependency fields of Marketplace artifacts.

- The Studio experiment used a new local root and two project directories with only the reviews fixture, no prepared agent instructions or project dependencies. We installed the three exact canaries on 2.125.0-canary.de6f11378. After a network timeout we used checksum-verified cached artifacts and a local mirror of the release binary. The VibeProxy adapter was present after an unexpected install response and needed an explicit trust grant. We used local candidate packages for Studio, Agents, Host, Gateway, runtime, MCP, contracts, scaffold, logging and Marketplace. The installed SDK was required to build the Studio remote. The SDK from the other checkout produced a CSS module error. Both plugins generated their own dependencies.
- Separately we installed the platform into another empty home and project from the registry using a local release binary mirror. An explicit request file without Marketplace specs installed only the platform and adapters. We then used the local Marketplace npm source build with the actual installer Gateway client and the three selectors from a custom-plugins canary plan. No manual version pins. After restarting, the platform-scoped Marketplace list confirmed all three packages enabled at 2.124.1-canary.de6f11378. This was a staged integration. The published runtime lacks the new channel selector. No release, live signed-registry canary promotion or single-command published install was verified.
- In Studio we enabled the built-in project endpoint, issued a restricted grant and selected the same ten read tools for each project. Browser cancellation issued nothing. The Host stored the credential and verified the runtime call, project and operator. The browser received a binding receipt. Dev and Ask stayed active. We used the actual approval controls for reads, commands and edits. The script accepted only listed read-only MCP calls automatically. Both grants were revoked in Studio. Repeating connection discovery then failed with HTTP 503. A separate local scoped-token Playwright test confirmed HTTP 401 on a revoked credential. Secured and remote deployments were outside this experiment.

## Comparison

The table takes the last paired observation of each task. Plugin totals include the initial approval expiry and all continuation turns. Each pair ran in local Studio with separate projects. Native used VibeProxy gpt-6-luna. Codex used the signed-in Codex CLI backend with its default model. Tool counts include internal reporting where present. Approvals count prompts including expired ones. Seconds exclude measured time waiting for approvals, setup, the time between turns, activation and the operator's UI checks.

| Task | Native / Codex tokens | Active seconds | Approval prompts | Tool results |
| --- | ---: | ---: | ---: | ---: |
| Workflow health and discovery | 6,162 / 8,971 | 8.8 / 17.5 | 2 / 2 | 3 / 3 |
| Project warnings and errors over 30 minutes | 6,378 / 4,089 | 8.4 / 14.9 | 1 / 1 | 2 / 1 |
| Plugin scaffold preview | 10,570 / 7,056 | 10.9 / 15.8 | 1 / 1 | 3 / 2 |
| MCP catalog diagnostics | 6,043 / 3,656 | 7.2 / 9.4 | 1 / 1 | 2 / 1 |
| Create a manual workflow | 28,297 / 14,906 | 29.9 / 24.5 | 4 / 3 | 8 / 5 |
| Diagnose failed workflow | 20,507 / 17,368 | 17.5 / 23.5 | 3 / 2 | 4 / 5 |
| Compare two runs | 14,810 / 21,347 | 14.3 / 23.0 | 3 / 3 | 4 / 6 |
| Build a plugin and offer activation | 433,899 / 95,926 | 300.0 / 169.6 | 25 / 8 | 69 / 21 |
| Diagnose a missing dependency | 33,576 / 30,785 | 32.1 / 36.7 | 3 / 3 | 13 / 8 |
| Total | 560,242 / 204,104 | 429.1 / 334.9 | 43 / 24 | 108 / 52 |

These are accumulated input and output tokens including cached input reads. Native counts uncached input from promptTokens and adds cachedTokens. Codex inputTokens already includes cachedInputTokens. Of the total, fresh input was 69,403 / 37,957, cache reads 480,689 / 160,576 and output 10,150 / 5,571. Without plugin creation, total traffic was 126,343 / 108,178, fresh input 21,380 / 23,930 and active seconds 129.1 / 165.3. The plugin accounts for 95% of the total gap. These measurements cover two configured products with warm and changing caches. They cannot establish prices or isolate the effect of the model. The raw sample consists of 35 turns including repeats across builds. It excludes a separate browser regression test.

## Checks and iterations

1. **Plugin.** Both first turns timed out awaiting approval of a file change during operator delay. Neither linked anything. The continuation used 44 Native tool results versus 12 for Codex. Across the plugin task Native read 29 files, repeated discovery, changed the same page several times and initially used a broken relative import. A failed npm verification led to switching package managers. A passing Corepack check did not clear the original failed operation. Native described a working build without showing an offer. We requested a Russian menu label and a new build. Each project then showed the correct folder and permissions, had no link before approval and needed exactly one Connect plugin click. Open plugin loaded /p/review-queue. The rendered table contained #43 (40 h), #41 (32 h), #42 (25 h), in that order. Anna, Boris, reset and reload passed. Neither merged nor exactly 24-hour entries appeared. The additional Native recovery was counted. The final Corepack handling, pre-completion reminder and failure display have regression coverage. No new from-scratch plugin race was run on that final build.
2. **Workflow.** Both projects initially had a healthy engine and empty manual catalog. Both agents created a manual review-signal with one required string input. An operator triggered two runs per project in Studio. Standup produced the requested line and exit 0. Offline produced the exact failure line and exit 17. CLI history after the last analysis still contained just those runs. Both YAML hashes were unchanged. Native timings were 395 ms and 413 ms, Codex timings 408 ms and 424 ms. Every history comparison reproduced both project-specific IDs and durations. Native's independent verification indicator still does not credit ordinary shell or catalog checks.
3. **Log summary.** Both used a shell clock before the server-side interval existed. Native also tried an incorrect date. With lastMinutes both used one MCP call with actual UTC bounds, 0 errors and 1 warning each. Native traffic fell from 13,357 to 6,378 and Codex from 5,838 to 4,089. The time windows and cache warmth differed.
4. **Failure analysis.** Native failed-run list text fell from 10,108 to 978 characters. A default log page fell from 12,151 to 1,481. Default pages retain event text and codes, mark omissions and allow retrieving the full page. Native initially used 18,262 tokens, then 13,394 and 10,647. In the lowest-traffic answer it missed the explicit offline condition and suggested a service outage. After clarifying the limits of log evidence, Native chose full logs, found the condition and used 20,507 tokens. Codex used 21,132, 14,836, 17,322 and 17,368. All final answers named the correct step, line, code and offline input. Compact response size alone did not guarantee lower total traffic.
5. **Command errors.** On a second freshly generated plugin without dependencies, npm run verify failed inside type-check. The old message blamed npm. The fixed tool exposed the actual missing tsc and exit 127. In the first diagnostic run the Codex integration discarded the explanation when the command failed. After the fix, both Studio chats retained the failed status and the correct diagnosis after reload. The untrusted plugin stayed disconnected. A failed command in a successful diagnostic task still causes a failed run status, so this is not an all-green result.
6. **Verification.** Focused suites included 121 agent tests, 48 Host tests, 8 Gateway tests, MCP routing and projection tests, Studio tests, installer scenario, wizard and selector tests, and release packaging tests. Live Playwright checked binding and cancellation, grant revocation, original versus projected MCP pages and the nested shell failure. Catalog validation found 344 cases, 7,166 claims and zero diagnostics. The full monorepo build and CI were not run. All five targeted Go packages passed. The resolver used a cached generated OpenAI adapter requirements artifact because this checkout had no adapter dist.

Both temporary installations and the browser were stopped. Test grants were revoked. Generated dependency directories and package caches were removed from the disposable roots. Local screenshots and per-turn metrics are kept outside git under .kb/run-artifacts/harness/e15.

## Task texts

> Как дежурный я хочу понять, доступен ли движок workflow в текущем проекте и какие ручные workflow уже можно запустить. Проверь живое состояние через KB Labs MCP, назови источник и конкретные найденные определения. Ничего не меняй и не запускай.


> Я тимлид. Посмотри через KB Labs MCP последние 30 минут логов текущего проекта. Назови отдельно число ошибок и предупреждений, укажи границы выборки и что стоит проверить первым. Не придумывай причины и не меняй систему.


> Я разработчик. Через KB Labs MCP проверь, что реально сгенерирует стандартный standalone-плагин ops-board с CLI и страницей Studio. Мне нужны точные пути к файлам страницы, обработчика команды и манифеста, команда в CLI и маршрут страницы. Ничего не записывай.


> Я сопровождаю платформу. Есть ли в этом проекте команды плагинов, которые не попали в MCP из-за ошибок загрузки? Проверь через встроенную диагностику KB Labs MCP и перечисли конкретные проблемы, если они есть. Не меняй систему.


> Создай в этом проекте workflow review-signal с ручным запуском и обязательным строковым входом queue. Один шаг должен вывести в лог «Review queue: <значение queue>». Если queue равно offline, вместо этого выведи «Review service unavailable» и заверши шаг с кодом 17. Без внешних запросов и расписания. Через KB Labs MCP проверь, что workflow доступен в Studio. Я запущу его сам.


> Разбери через KB Labs MCP по логам последний неудачный запуск workflow review-signal в этом проекте. Назови ID запуска, упавший шаг, точную строку ошибки и код выхода. Объясни причину, если она видна, и предложи следующий шаг. Не меняй файлы и не перезапускай workflow.


> Сравни через KB Labs MCP два последних запуска review-signal в этом проекте. Назови оба ID, значение queue, статус и фактическую длительность каждого. Объясни, почему один завершился ошибкой. Не запускай workflow и не меняй файлов.


> Я тимлид. Хочу перед стендапом видеть, у кого зависли ревью. Проверь шаблон через KB Labs MCP. Создай плагин review-queue со страницей Studio на русском. Возьми данные из reviews.json в проекте, встрои их в плагин. Покажи открытые PR, ожидающие строго больше 24 часов, самые старые сверху, и дай отфильтровать по ревьюеру. На странице показывай номер PR, часы и ревьюера. Проверь сборку и поведение. Спроси, подключить ли его. До моего согласия не подключай.


> Продолжай с текущего состояния. Доведи до работающей страницы, проверь и предложи подключение. Сам не подключай.


> В меню Studio ещё осталось английское название Review-queue. Переименуй пункт в «Очередь ревью», повтори проверку со сборкой и предложи подключение. Сам не подключай.


> Я разработчик. Сверь через KB Labs MCP структуру нового standalone-плагина build-check со страницей Studio. Затем в .kb/plugins/build-check выполни npm run verify и по фактическому выводу скажи, что именно сломалось, какой код выхода, что делать дальше. Ничего не исправляй, зависимости не устанавливай, плагин не подключай.
