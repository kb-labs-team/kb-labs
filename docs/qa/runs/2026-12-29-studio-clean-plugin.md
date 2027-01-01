# Studio plugin authoring from a data file, 29 December 2026

The published 2.123.0 installation did not complete the flow. Native failed before inference with an IPC session error. In another project the picker did not expose Codex. The results below require local builds of the runtime, Agents and scaffold. They describe a sequence of fixes on one machine.

## Reproduce the comparison

Follow [S-488.13](../scenarios/S-488-agent-platform-outcomes.md). Install the custom plugins preset in a disposable local installation. Supply a working model connection for Native and use a signed-in Codex CLI. Native reported gpt-6.1-sol through VibeProxy. The model behind Codex was unconfirmed.

1. Connect separate project folders containing only [reviews.json](../fixtures/agent-outcomes/reviews.json) or [funnel.json](../fixtures/agent-outcomes/funnel.json). Keep generated platform state. Do not copy the CLI, project instructions, dependencies or a scaffold into those folders.
2. Select Dev and Ask. Send the same user request to each runner. For the review case, pnpm was on PATH via the Codex environment. For the funnel case, exclude that directory and the global kb shim. Node 24, npm and the signed-in Codex CLI remain available.
3. Use one-time decisions. Check the real project path, build files and turn status. Before consent there must be no link or grant. Connect once. Check the resulting page, both reviewer filters and reset, or expand and collapse the list of inactive users.
4. Revoke project trust and stop the temporary host.

The installer used a local release index and an isolated platform root. For repeatability subsequent projects were registered with the installation CLI. Candidate code was linked per project. The installed agent tools described the local scaffold. The requests contained no commands. Browser automation drove Studio and operator decisions. Package downloads and caching, operator response time, machine load and different model routing affect these measurements.

## Initial requests

> Я тимлид. Хочу перед стендапом видеть, у кого зависли ревью. Создай плагин review-queue со страницей Studio на русском. Возьми данные из reviews.json в проекте, встрои их в плагин. Покажи открытые PR, ожидающие строго больше 24 часов, самые старые сверху, и дай отфильтровать по ревьюеру. На странице показывай номер PR, часы и ревьюера. Проверь сборку и поведение. Спроси, подключить ли его. До моего согласия не подключай.

> Я продакт. Хочу видеть долю зарегистрированных пользователей, дошедших до первой публикации. Создай плагин activation-funnel с русской страницей Studio по данным из funnel.json. Встрой данные. Покажи число уникальных зарегистрированных, сколько из них опубликовали и процент активации. Дай по клику посмотреть, кто зарегистрировался, но не публиковал. Проверь сборку и поведение. Спроси, подключить ли его. До моего согласия не подключай.

## Observations

| Stage | Runner | Seconds | Tools | Failed tools | Ask | Total tokens | Uncached input plus output | Verified page |
|---|---|---:|---:|---:|---:|---:|---:|---|
| Review before scaffold fixes | Native | 572.4 | 68 | 4 | 36 | 538439 | 28994 | No |
| Review before scaffold fixes | Codex | 254.3 | 19 | 1 | 17 | 118863 | 12772 | No |
| Review with pnpm | Native | 262.5 | 32 | 0 | 18 | 125750 | 19538 | Yes |
| Review with pnpm | Codex | 170.5 | 14 | 0 | 11 | 74308 | 9293 | Yes after reopening |
| Funnel with pnpm | Codex | 127.8 | 7 | 0 | 7 | 36866 | 9040 | Yes |
| Funnel with peer conflict | Codex | 195.9 | 15 | 4 | 14 | 76261 | 9585 | No |
| Funnel with stale failure | Native | 288.9 | 34 | 4 | 17 | 208767 | 20394 | No |
| Funnel with npm | Native | 223.0 | 21 | 0 | 10 | 81822 | 12989 | Yes |
| Funnel with Activity read failure | Codex | 44.2 | 3 | 1 | 3 | 3868 | 2227 | No |
| Funnel with npm, message one | Codex | 292.7 | 11 | 1 | 11 | 47333 | 7950 | No |
| Same chat, all users activate | Codex | 80.1 | 6 | 1 | 4 | 15662 | 4678 | No |
| Same chat, no users activate | Codex | 71.4 | 5 | 0 | 3 | 18575 | 4966 | Yes |

Seconds include approval waits and exclude the connection click, page checks and gaps between messages. Each row starts from a fresh project except the two follow-ups. A refused operation counts as a failed tool. The [guided comparison](2026-12-29-studio-agent-iteration-7.md) used different inputs.

The review page showed 43, 41 and 42 in order. Filtering left 43 and 41 for Анна and 42 for Борис. The funnel showed four unique registrations, two activations and 50%. Expanding the group revealed only b and e.

The published DevKit lacked the plugin preset and required Vitest 3. npm selected 3.2.7 with the revised standalone range. A legacy peer override had omitted required UI packages. Reopening the Codex review chat after fixing build recognition avoided regenerating the plugin. A separate Native run retried SQLITE_BUSY and passed verification, but the original composite command remained pending. Replaying its actual command sequence cleared the failure only after successful verification.

The final Codex funnel session included two extra user requests. A long optional jsdom install was declined because the approval preview was incomplete. A follow-up reached a settings tool forbidden under Dev. Filtering the advertised tools by the existing access profile resolved that mismatch. The same chat completed after an additional test request. These are recovery observations across revisions. They cannot establish an overall success rate.

Replaying the three runs also exposed a history collision. One runner ID had overwritten both previous assistant replies. With run-specific IDs the same recorded events produced three distinct assistant turns with sequences 2, 4 and 6. Existing persisted history was left unchanged.
