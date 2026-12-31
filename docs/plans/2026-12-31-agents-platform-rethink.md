# Переосмысление KB Labs Agents (`/p/agent`): Продуктовый дизайн, JTBD, UI/UX и архитектура

> **Статус:** v2.3 (No-Legacy) — все 5 правок Pass 2 получили `PASS` в Pass 3 `codex exec -m gpt-6.3-astra`; внесены 3 финальные P1-доводки, 2 консистентных уточнения и явная директива владельца **No-Legacy** (без поддержки старых сессий, легаси MCP-хэш фолбэков и `SessionSelector.tsx`). Wave 0 (`ADR-0073` + кейсы `S-475`..`S-487`) — готова к валидации/ревью.
> **Дата:** 2026-12-31
> **Ветка / worktree:** `codex/agent-studio-run` (`.worktrees/agent-studio-run`)
> **Резервируемые идентификаторы:** `ADR-0073`, продуктовые кейсы `S-475`..`S-487` (максимальный существующий ADR — [`ADR-0072`](../adr/0072-visual-workflow-studio.md), максимальный кейс — [`S-474`](../qa/scenarios/S-474-agent-tool-input-recovery.md)).
> **Связанные ADR, кейсы и решения:** [ADR-0049](../adr/0049-unified-error-envelope-and-catalog.md), [ADR-0050](../adr/0050-product-cases-are-the-specification.md), [ADR-0057](../adr/0057-studio-navigation-panels.md), [ADR-0061](../adr/0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0062](../adr/0062-studio-and-plugin-internationalization.md), [ADR-0063](../adr/0063-pluggable-auth-adapters-and-project-rbac.md), [ADR-0064](../adr/0064-distributed-execution-plane-and-project-nodes.md), [ADR-0065](../adr/0065-execution-scoped-plugin-settings-and-user-preferences.md), [ADR-0066](../adr/0066-staged-adapter-config-and-async-host-restart.md), [ADR-0067](../adr/0067-platform-owned-mcp-registry-and-external-connect.md), [ADR-0068](../adr/0068-governed-outbound-mcp-capabilities-and-proposals.md), [ADR-0071](../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md), [ADR-0072](../adr/0072-visual-workflow-studio.md), [S-413](../qa/scenarios/S-413-external-mcp-connect-and-cli-backends.md), [S-468](../qa/scenarios/S-468-agent-platform-outcomes.md), [decisions.md](../product/decisions.md).

---

## Содержание

- [Часть I. Продуктовый дизайн, JTBD, режимы, принципалы и RBAC](#часть-i-продуктовый-дизайн-jtbd-режимы-принципалы-и-rbac)
- [Часть II. UI/UX-дизайн, информационная архитектура и сквозные флоу](#часть-ii-uiux-дизайн-информационная-архитектура-и-сквозные-флоу)
- [Часть III. Архитектура системы (контракты, транспорт, поверхности и безопасность)](#часть-iii-архитектура-системы-контракты-транспорт-поверхности-и-безопасность)
- [Часть IV. Продуктовые кейсы, ADR-0073, волны внедрения и 4-gate приёмка](#часть-iv-продуктовые-кейсы-adr-0073-волны-внедрения-и-4-gate-приёмка)
- [Review Log](#review-log)

---

## Часть I. Продуктовый дизайн, JTBD, режимы, принципалы и RBAC

### 1. Продуктовый тезис и дифференциация

Текущий `/p/agent` воспринимается как «чат-бот с MCP и 4 модалками». Мы используем **эвристику 80/20** (дизайн-ориентир, не метрика паритета с конкурентами):

- **Привычная база (мышечная память Claude Code / Codex App / Cursor):** один основной диалог и композер, чистая навигация по сессиям, видимый контекст проекта и `worktree`, просмотр изменений рядом с перепиской, явный выбор раннера и источника инференса, draft-only переходы.
- **Ключевое отличие KB Labs (ядро JTBD-3 + JTBD-4 + JTBD-6):**
  > *«Я описываю инженерный исход, проверяю то, что собрал агент, подтверждаю использование в своём проекте и проверяю результат через реального потребителя KB Labs».*
  Три главных сквозных пути (из [S-468](../qa/scenarios/S-468-agent-platform-outcomes.md)):
  1. **Собрать плагин** → проверить права → подключить → открыть живую страницу и увидеть верные данные проекта.
  2. **Разобрать упавший workflow / логи** → увидеть точные доказательства проекта/окна времени → вернуться к конкретному запуску или логам.
  3. **Создать автоматизацию** → проверить черновик и схему → сохранить ревизию → явно запустить одобренную ревизию и увидеть исход.

**Архитектурный принцип:** `@kb-labs/agents` не знает о внутренних кишках Studio и не содержит доменной логики Workflows, Logs, Commit, Adapters или Marketplace. Сначала мы доказываем первые 2–3 доменные интеграции (Wave 3), а затем обобщаем протокол поверхностей (Wave 4).

### 2. Явные Non-Goals

1. **Не заменяем IDE** (нет встроенного LSP/многофайлового редактора).
2. **Не хардкодим домены платформы в `@kb-labs/agents`** (мигрируем существующий `LocalPluginOffer` только после того, как замена пройдёт те же поведенческие кейсы `S-468.12–14`).
3. **Не подключаем CLI-харнессы тайно и не читаем/не храним чужие OAuth-токены** (`S-413.4`).
4. **Не обходим Trust Gate, RBAC, Activity Center и CAS/digest-проверки** ([ADR-0061](../adr/0061-platform-trust-boundaries-and-capability-scoping.md), [ADR-0068](../adr/0068-governed-outbound-mcp-capabilities-and-proposals.md), [ADR-0071](../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md), [ADR-0072](../adr/0072-visual-workflow-studio.md)).
5. **Не представляем React-провайдеры или `SurfaceHostBridge` как самостоятельный security sandbox** (`ADR-0061:30` разделяет кооперативную governance-модель и изоляцию выполнения).
6. **Не обещаем `team/cloud` (`kb-node`, `ADR-0064`) в Release 1** — помечается как `planned`.
7. **No-Legacy cutover (директива владельца, 2026-12-31):** мы **не** поддерживаем миграцию или обратную совместимость со старыми pre-rethink сессиями (`origin: 'unknown'` исключён — каждая сессия создаётся с обязательными серверными `origin` и `ownerUserId`). Убираем легаси `mcp_<server>_<hex8>_(search|call)` display-фолбэк, мёртвый `SessionSelector.tsx` и старые блокирующие модалки (`PlanReview`, `RunActivity`, `ContextInspector`) при переключении на `Right Inspector`. Поведенческие security-инварианты `S-468.12–14` при этом **не ослабляются**.

### 3. Персоны и 7 ключевых JTBD

| ID | Персона | JTBD (Situation → Motivation → Outcome) |
| --- | --- | --- |
| **JTBD-1** | Новый локальный разработчик (`local`) | Когда я установил KB Labs и у меня есть локальный `Codex CLI`, я хочу увидеть, что бинарник найден, явно проверить готовность и подключить его как раннер по умолчанию без API-ключей. |
| **JTBD-2** | Разработчик в ежедневной работе (`local` / `secured`) | Когда я поручаю агенту задачу по коду в ветке или `worktree`, я хочу независимо управлять режимом `План` и политикой доступа (`Спрашивать / Авто / Полный`) и видеть чистый diff сессии рядом с диалогом, чтобы уверенно принять или откатить изменения. |
| **JTBD-3** | Инженер автоматизаций (`local` / `secured`) | Когда я прошу агента создать или починить workflow, я хочу увидеть черновик (step-spine + валидация + права), открыть привязанный к ревизии черновик в Visual Workflow Studio (`ADR-0072`), сохранить ревизию и отдельно запустить одобренную ревизию. |
| **JTBD-4** | Автор плагинов и адаптеров (`local`) | Когда я создаю плагин или адаптер с агентом, я хочу проверить собранный артефакт и его права, явно подтвердить подключение (с сохранением staged vs active границ `ADR-0066` для адаптеров) и проверить реального потребителя. |
| **JTBD-5** | Разработчик / оператор (`local` / `secured`) | Когда агенты работают параллельно (Studio, CLI, workflow, триггеры), я хочу видеть их в одном `Sessions Hub` с серверным `origin` и статусами, требующими действия, и открывать **связанный интерактивный диалог** от автоматизационной сессии без подмены её прав и аудита. |
| **JTBD-6** | Дежурный разработчик (`local` / `secured`) | Когда я вижу упавший workflow или спайк ошибок в `/observability/logs`, я хочу передать доказательства в новый черновик агента (не теряя свой текущий черновик), а из ответа вернуться прямо к исходному запуску или отфильтрованным логам. |
| **JTBD-7** | Командный разработчик / админ (`secured`) | Когда команда работает в общем self-hosted проекте, я хочу единые `AGENTS.md`, навыки, RBAC-ограниченные MCP-инструменты и аудируемые подтверждения без утечек между проектами и без доступа к host PATH. |

### 4. Матрица возможностей по режимам развёртывания

| Возможность | `local` (solo, браузер и Host на одной машине) | `secured` (self-hosted team) | `team / cloud` (`kb-node`, post-R1) |
| --- | --- | --- | --- |
| **Идентичность** | **supported** — синтетический `local-admin` с проверкой loopback provenance ([decisions.md:127–131](../product/decisions.md)); `localMcpAuth: 'required'` для внешнего MCP | **supported** — аутентифицированный человек, проектный RBAC (`ADR-0063`) | **planned** (`ADR-0064`) |
| **CLI-харнесс (`Codex`, далее `Claude`)** | **supported** (`codex` реализован, `Ask` через `codex-interactive.ts`; `claude` в Wave 4) | **not applicable** — PATH никогда не зондируется (`S-413.4`) | **planned** |
| **Native Runner (API)** | **supported** | **supported** | **planned** |
| **Worktree и ФС** | **supported** — локальный checkout и worktree | **supported** — checkout на Host (пути хоста скрыты) | **planned** |
| **Экосистемные поверхности** | **supported** — `host` registry + `plugin` MF (Trust Gate) | **supported** — только доверенные и доступные по живым `auth.permissions` | **planned** |
| **Сессии из Workflow / Триггеров / CLI** | **supported** — `origin` определяется сервером | **supported** — в границах `tenantId`/`projectId` и роли | **planned** |
| **Активация локального плагина** | **supported** — `local` mode (`S-468.12–14`) | **not applicable** — через защищённый Marketplace/admin flow | **planned** |
| **Деградация** | **degraded/fallback** — честный fallback, блокеры без тихого fallback (`S-468.2`) | **degraded/fallback** — то же + честный `401/403` | **planned** (`0 nodes online`, `S-422`) |

### 5. Модель принципалов (выровнена с `ADR-0063` и `ADR-0071`)

В отличие от упрощённого объединения делегированных токенов, архитектура строго различает **4 класса принципалов** ([ADR-0071:85–91](../adr/0071-asynchronous-event-triggers-and-durable-workflow-delivery.md), [ADR-0063:189–194](../adr/0063-pluggable-auth-adapters-and-project-rbac.md)):

| Принципал | Назначение по контракту | Может создавать / запускать | Запрещено |
| --- | --- | --- | --- |
| **Human operator** (`secured` login session или `local-admin` с verified loopback provenance по `decisions.md:127–131`) | Интерактивные решения и governance | Ручные чаты (`origin: 'studio'`), `ToolApprovals`, решения по proposal в Activity Center, `local` trust grant, `POST /backends/:id/verify` | Обходить `owner-reauthenticated` step-up для platform-level операций |
| **PAT (`kbl_pat_*`)** | Делегированный developer CLI / внешний MCP | `origin: 'cli'` сессии и разрешённые MCP-вызовы в рамках своих `allowedProjectIds` и permissions | Самостоятельно одобрять proposals, выдавать trust, вызывать `verify` или расширять гранты (`S-413.3`) |
| **Platform App (`kbl_app_*`)** | Авторизованный приём внешних событий (webhooks/ingress) | Только публикация/приём событий в триггер-конвейер (`ADR-0071`) | Напрямую запускать интерактивные чаты или менять настройки/гранты |
| **`AutomationPrincipal`** | Исполнение автоматизаций по выданному `AutomationGrant` | Автоматизированные запуски и сессии (`origin: 'workflow' | 'trigger'`), строго в пределах гранта | Расширять свой грант или выполнять interactive human approvals |

**Правило передачи автоматизационной сессии человеку (Handoff, не Resume!):**
- `origin` всегда вычисляется **сервером** (клиент не может подделать `origin`).
- Когда человек нажимает **«Продолжить в чате»** на сессии `origin: 'workflow' | 'trigger'`, система создаёт **связанный интерактивный разговор** (`parentSessionId`, `origin: 'studio'`, ссылка на исходный запуск и его read-only доказательства) со **собственным** полномочием человека.
- Исходный запуск автоматизации, его `AutomationGrant`, `AutomationPrincipal` и аудит-история остаются **неизменными**.

### 6. Операционная матрица RBAC (выровнена с `permissions.ts`, `roles-store.ts`, `ADR-0065`, `ADR-0067`)

Источники истины: [`core/contracts/src/permissions.ts:113–132`](../../core/contracts/src/permissions.ts), [`services/gateway/auth/src/roles-store.ts:38–93`](../../services/gateway/auth/src/roles-store.ts), [`plugins/agents/src/manifest.ts:449–470`](../../plugins/agents/src/manifest.ts) (`shell-exec`, `fs-write`, `mcp-manage`), [ADR-0065 §9](../adr/0065-execution-scoped-plugin-settings-and-user-preferences.md), [ADR-0067:38](../adr/0067-platform-owned-mcp-registry-and-external-connect.md).

Кастомные роли наследуют права автоматически, потому что UI и API проверяют **эффективные permissions**, а не имена ролей:

| Операция | Требуемые эффективные права / условие | Владелец решения | Дефолтные встроенные роли |
| --- | --- | --- | --- |
| Read sessions / transcript / net diff | `projects:read ∧ plugin:@kb-labs/agents:access` | `@kb-labs/agents` | `owner`, `org-admin`, `project-admin`, `developer`, `viewer` (read-only) |
| Run / message / branch | `projects:read ∧ plugin:@kb-labs/agents:access` + write/run-проверка (не `viewer`) + capability `shell-exec`/`fs-write` по политике | `@kb-labs/agents` | `owner`, `org-admin`, `project-admin`, `developer` |
| User preferences (`scope: "user"`, `ADR-0065 §9`) | `projects:read ∧ plugin:@kb-labs/agents:access` (только свой `userId`, только `userOverridable`) | Platform `PluginSettingsStore` | `owner`, `org-admin`, `project-admin`, `developer`, `viewer` |
| Project settings (`Skills`, `AGENTS.md`, `Command permissions`, `scope: "project"`) | `projects:read ∧ plugins:write ∧ plugin:@kb-labs/agents:access` | `@kb-labs/agents` + Platform | `owner`, `org-admin`, `project-admin` |
| Propose MCP / trigger change | `plugin:@kb-labs/agents:mcp-manage` (в рамках `ADR-0068`/`ADR-0071`) | Host / Activity Center | В рамках разрешённого скоупа |
| Approve / decline **MCP server** proposal & mutations (`ADR-0067:38`) | `platform`: `platform-settings:write` + human `browser-operator` + same-origin/CSRF + owner step-up. `project`: `projects:read` + (`plugins:write` **∨** `platform-settings:write`) + human `browser-operator` + same-origin/CSRF | **Activity Center** / Platform MCP | `owner`; для `project` — `project-admin` / `org-admin` / `owner` |
| Approve / decline **trigger** proposal (`ADR-0071`) | `activity:answer` + `project:automations:manage` (атомарная активация subscription + `AutomationGrant`) | **Activity Center** | `owner`, `org-admin` (по праву), `project-admin` (project-scope) |
| Answer interactive **tool confirmation** (`ToolApprovals`) | `activity:answer`, привязанное к активному `runId`/`sessionId` (без расширения прав проекта) | **Activity Center** | `owner`, `org-admin`, `project-admin`, владелец запуска |
| Archive session | Своя ручная сессия или `plugins:write` | `@kb-labs/agents` | `owner`, `org-admin`, `project-admin`, владелец |
| Delete session *(только после Wave 0 ownership/provenance!)* | `owner` сессии (`origin.kind === 'studio' \| 'cli'`) ИЛИ `plugins:write` (с Tier-2 capability `plugin:@kb-labs/agents:sessions-delete` для кастомных ролей); `409` на активном запуске | `@kb-labs/agents` | Владелец (своя ручная/CLI) / `project-admin`+ |
| Local CLI `verify` (`POST /backends/:id/verify`) | Только `local` mode + verified loopback `local-admin` | Platform local operator contract | `local-admin` |
| Local plugin trust grant | `marketplace:trust` + `local` mode + verified loopback `local-admin` | Marketplace / Trust Gate | `local-admin` / `owner` |
| Render `plugin` surface `P` | `plugin:P:access` + `surface.requiredPermissions` + Trust Gate | **Studio Host** (не `@kb-labs/agents`, `S-403.3`) | По эффективным правам вызывающего |
| Render `host` surface (`studio-core`) | Права конкретной платформенной поверхности | **Studio Host** | По эффективным правам вызывающего |

---

## Часть II. UI/UX-дизайн, информационная архитектура и сквозные флоу

Соответствует [kb-labs-studio-visual](../../.agents/skills/kb-labs-studio-visual/SKILL.md), [design-system.md](../../.agents/skills/kb-labs-studio-visual/references/design-system.md), [ux-hierarchy.md](../../.agents/skills/kb-labs-studio-visual/references/ux-hierarchy.md) и [kb-labs-product-ux-review](../../.agents/skills/kb-labs-product-ux-review/SKILL.md).

### 1. Топология рабочего пространства (3 зоны)

```mermaid
flowchart LR
  Rail["Studio Rail (48-50px, монохром)"]
  Hub["Sessions Hub (240px)<br/>Фильтры · Требует внимания · Даты"]
  Chat["Conversation & Composer (flex: 1, max 840px)<br/>Шапка · Транскрипт + Inline Surfaces · Композер"]
  Insp["Right Inspector (360-460px, collapsible)<br/>Изменения · План · Запуски · Контекст · Surface"]

  Rail --> Hub
  Hub --> Chat
  Chat -. "открывается по клику или при плане/diff" .-> Insp
```

- **Desktop (`>= 1024px`, эталон `1440×900`):** левый `Sessions Hub` (`240px`, сворачиваемый) + центральный поток `max-width: 840px; padding-inline: 20px` + опциональный `Right Inspector` (`360–460px`; при `< 1280px` — `L3` overlay-drawer).
- **Tablet (`768–1023px`, эталон `834px`):** `Sessions Hub` и `Right Inspector` — `L3` overlay-drawers.
- **Mobile (`< 768px`, эталон `390×844` iOS/Tauri):** Top Bar с экраном + компактным chip проекта; sticky-футер `Sessions Hub` (`safe-area-inset-bottom`); `Right Inspector` как bottom sheet (`20px` радиус, grab handle); `font-size: 16px` на полях ввода; `≥ 44×44px` touch targets; без desktop-копирайта (`"Enter — отправить"`) на touch; ноль фантомного внешнего скроллбара.
- **Иерархия и акценты:** 4-tier pyramid, макс. 1 solid inverse primary CTA на область решения, семантический цвет только для исключений, `tabular-nums`, единый Lucide pack (`<UIIcon>`), непрозрачные `L3` модалки/поповеры (`>= 0.94`).

### 2. Детальные флоу

#### Flow A — Обнаружение и 1-click подключение локального CLI-харнесса (`local` mode)

Четыре **раздельных** состояния: `discovery` (наличие бинарника по PATH) → `readiness` (результат `verify`) → `execution` (успешный ход) → `user preference` (сохранённый `defaultBackend`).

- Первичная карточка **честно** говорит: **«Обнаружен Codex CLI»** *(а не «подписка уже активна» — мы не знаем статус входа до явного клика!)*.
- Кнопки карточки:
  - **`Проверить и подключить`** → `POST /backends/codex/verify` → при `ready` сохраняет `defaultBackend='codex'` через `/api/v1/plugins/settings` (`ADR-0065`); при `needs_login` показывает точную команду (напр. `codex login`) + `Проверить снова`.
  - **`Использовать Native (API)`** → сохраняет `defaultBackend='native'` (долгосрочная preference).
  - **`Позже`** → **только скрывает карточку на текущую браузерную сессию** (`sessionStorage`), не мутируя настройки.
  - **`Больше не предлагать`** (вторичное действие) → сохраняет долговечный `backends.onboardingDismissed = true` по `ADR-0065`.
- **Pre-send прозрачность (`S-468.1`):** до отправки всегда видны исполнитель/раннер, проект, эффективные права и источник аутентификации (или `неизвестно`).
- **Studio `Codex` `Ask` (`S-413.5`):** работает через изолированный App Server bridge (`codex-interactive.ts`), **не требуя** переключения в `Full access`.
- **Блокеры без тихого fallback (`S-468.2`):** раздельно показываются отсутствующий бинарник, недоступный логин хоста, недоверенная папка, неподдерживаемые подтверждения записи, исчерпанная квота и `secured` mode — черновик сохраняется, тихого fallback в `Full access` или платный Native API нет.

#### Flow B — Sessions Hub

- Верх: `+ Новый чат`, `Поиск`, фильтр-пилюли (`Все` · `Мои` · `Авто` · `Ждут`).
- Группы: **`Требует внимания`** (**только** `waitingApproval`, `failed`, `interrupted` — **не** пассивные `running` сессии!) → **`Закреплённые`** → **`Сегодня` / `Вчера` / `Ранее`**.
- Строка чата: у `completed` нет серой точки; у непрочитанного — жирный заголовок + точка `6px` (текст `"Не прочитано"` только `sr-only`); справа — origin-бейдж (только если не `studio`), чистый diff `+42 -8` или время (`12м`); кнопка `⋮` на `:hover`/`:focus-within`/`pointer: coarse`; `UISkeleton` при загрузке.
- Сессии с `origin` отсутствующим (исторические) помечаются как `'unknown'`, защищаются от удаления разработчиком и остаются архивируемыми.
- Низ (`position: sticky; bottom: 0` на mobile): `Архивные чаты` · `Настройки агента`.

#### Flow C — Композер и живой контекст проекта

- **Раздельные `План` и `Доступ` (`S-364.37`, `S-368.3–4`):** могут жить в одной компактной группе триггеров, но представлены **двумя независимыми значениями**:
  - снимаемый чип/тоггл **`План`** (при выходе восстанавливает **прежнюю** политику доступа и сохраняет одобренную ревизию плана);
  - пикер **`Доступ`** (`Спрашивать` / `Авто` / `Полный` + вторичный `Профиль инструментов`: `Все` / `Разработка` / `Только чтение` + SPA-ссылки в `Разрешения команд` и `Активность`).
- **Пикер `Модель и раннер`:** prefetched `capabilities`, `Раннер` (только реализованные: `Codex`, `Native`; `Claude` с Wave 4), `Уровень`, `Глубина`; `Стиль ответа` и `Автоэскалация` под раскрывашкой `Дополнительно`.
- **Строка контекста нового чата (под композером):** реальное имя ветки **`⎇ <branch>`** (`Worktree` toggle) + тихий чип **`AGENTS.md · N навыков · M MCP`**.
- **`Connect external agent` (`S-413.2`, Ruling #5):** **нет** в панели композера; спокойная ссылка размещена в пустом состоянии `/p/agent` (*«Уже работаете в Claude Code / Cursor? Подключите KB Labs по MCP →»*) и в `Настройках агента`.
- Фильтрация `/` по состоянию чата; кольцо контекста с `trailColor: var(--border-control)` и `%`; единый `activePopover` mutex; выравнивание `max-width: 840px; padding-inline: 20px`.

#### Flow D — Экосистемные поверхности и жизненный цикл Workflow

**Жизненный цикл черновика Workflow (строго по `ADR-0072:152–158, 218–229` и `S-468.10`):**

```text
Proposed (AI/MCP предложение с baseDocumentHash + immutable finalDigest)
   → Reviewed draft (step-spine + валидация + derived permissions)
   → Explicit final-digest approval (любая существенная правка инвалидирует approval → нужно свежее подтверждение!)
   → Saved revision (отдельное явное сохранение в Git/YAML через Workflow Studio; расширение прав/грантов — отдельное одобрение)
   → Authorized manual run (явный запуск конкретной ревизии с проверкой прав)
```

- **Триггеры и `AutomationGrant` меняются отдельно** — создание черновика workflow никогда не включает триггер и не расширяет грант.
- **Инвалидация approval (`ADR-0072:218–229`):** любое изменение структуры шагов, выражений, входов или прав после просмотра сбрасывает `approvedDigest` и требует повторного явного одобрения финального digest человеком.
- **`WorkflowDraftCard`** (`inline`): компактный step-spine + валидация + права + **`Открыть в конструкторе`** (передаёт привязанный к ревизии draft ref в [`/p/workflows`](../../services/workflow/studio/src/manifest.ts)) + **`Открыть YAML / diff`** в `Right Inspector`. Без дублирования мини-`reactflow` графа (Ruling #3).
- **`WorkflowRunCard`** (`inline`): статус, длительность, упавший шаг → **`Открыть запуск`** и явные действия по контракту `ADR-0072`: **`Replay original`** | **`Run again`** | **`Rerun from here`** (не абстрактное «Повторить»!).
- **`PluginActivationCard`**: сохраняет все гарантии `S-468.12–14` (проект, версия, live-папка, права включая wildcard, явное согласие → link + trust grant → `Открыть плагин` только после появления в реестре).
- **`LogSummaryCard`**: UTC-интервал, счётчики warn/error/fatal, топ-источники → **`Открыть в Logs`** на реальный маршрут **`/observability/logs`** ([`paths.ts:5`](../../studio/app/src/modules/observability/paths.ts)) с предзаполненным фильтром.
- **`AdapterSetupCard`**: явно разделяет **staged** и **active** конфигурацию (`ADR-0066:41–46`) + проверку через реального потребителя (`S-468.8`).

#### Flow E — Единая карточка подтверждения (`AgentGateCard`) и клавиатура

- Единый визуальный контракт для `ToolApprovals`, `McpProposals`, `TriggerProposals`, `PluginActivation` (решения по proposal по-прежнему владеет **Activity Center**).
- Локализованный риск, объяснение, таймер `expiresAt`, `Отклонить` + 1 solid inverse primary CTA.
- **Клавиатура без конфликтов:**
  - **`Esc`** — **только закрытие верхнего слоя** (подсказки → поповер → drawer/инспектор). **Никогда** не отклоняет proposal и не останавливает запуск молча.
  - **`⇧Tab`** — переключение `План ↔ рабочий режим` **только при фокусе внутри textarea композера** (не ломает обратную Tab-навигацию по странице).
  - **`⌘N` / `Alt+N`** — новый чат; **`⌘.` / `Alt+.`** — Right Inspector.
  - **`Y`** — только одноразовое одобрение при фокусе на карточке (не `allow_project` и не trust grant).

#### Flow F — Нулевая связанность при навигации (Chat ↔ Studio)

Никаких `useOpenInAgent()`, `manifest.studio.intents`, реестров `accepts` или кнопок «под агента» внутри чужих плагинов.

1. **Чат → Экосистема:** 90% результатов инструментов рисуются универсальными структурированными блоками (`UIOutput` из `@kb-labs/plugin-contracts`: таблица, карточка, цепочка, json) + безопасная относительная ссылка на **собственный** маршрут домена (`/p/workflows/studio/...`, `/observability/logs?...`, `/p/<plugin>`). Кастомный MF-виджет `<UISurfaceSlot>` подключается **только opt-in**, когда без интерактивного React-UI действительно не обойтись.
2. **Studio → Чат:** плагины (`Workflows`, `Logs`, `Commit`, сторонние) **не пишут ни строчки кода для агента**. Опциональное действие уровня **Studio Shell** (в `⌘K` или тихая иконка в шапке, когда установлен плагин чата) передаёт **только текущий относительный URL** в новый черновик (сохраняя существующий неотправленный черновик пользователя, без автозапуска и с кнопкой возврата). Дальше агент сам читает детали через обычные MCP-инструменты.
3. **Недоверенные данные (`ADR-0072:229`):** внешние данные, прочитанные по ссылке, остаются отделёнными от инструкций пользователя.

#### Flow G — 6 состояний и закрытие дефектов live-аудита

- Все 6 состояний (`populated`, `loading` [`UISkeleton` с `padding: 12px 20px`], `empty`, `partial failure`, `unconfigured/blocked`, `error` + `Повторить`).
- Закрыты все live-дефекты (тихий `Sessions Hub`, mobile `ToolGroup`, `activePopover` mutex, непрозрачные `L3`-модалки, MCP fallback-парсер старых хэшей, `840px` + кольцо контекста + `16px`/`44px` mobile + убран `52px` хардкод и `"Enter — отправить"` на mobile, полный RU-паритет i18n, `AgentProjectSettings`: поиск/счётчик/источник навыков + Platform MCP в шапке + спокойный `UISwitch`).

---

## Часть III. Архитектура системы (контракты, транспорт, поверхности и безопасность)

### 1. Границы зависимостей и полный сквозной путь

```text
core/platform           (McpToolCallResult — опциональное НЕПРОЗРАЧНОЕ meta?: Record<string, unknown>, БЕЗ импорта plugin-contracts!)
        │
        ▼
core/plugin-contracts   (StudioSurfaceEntry, StudioSurfaceDescriptor, StudioPluginEntryV2; зависит от core-platform без цикла!)
        │
        ▼
core/runtime            (mcp-client-adapter.ts — проецирует ограниченное непрозрачное _meta.kbSurface в DTO без потери)
        │
        ▼
shared/http             (plugin-registry-routes.ts: manifestToStudioRegistryEntry — проекция только surfaces, 0 знаний об агентах)
        │
        ▼
sdk / studio-ui-kit     (UIOutput + ссылки, opt-in defineStudioSurface / attachSurface / useStudioSurface / <UISurfaceSlot>, AgentGateCard)
        │
        ├──► services/mcp                 (серверный генератор _meta.kbSurface + allowlist producer → allowed surfaces)
        ├──► services/workflow/studio     (opt-in ./WorkflowDraftCard, ./WorkflowRunCard)
        ├──► plugins/<domain>             (стандартный UIOutput + опционально свои поверхности; валидатор props)
        ├──► plugins/agents               (ЧИСТЫЙ плагин: локальные хуки, UIOutput, opt-in <UISurfaceSlot>)
        │
        ▼
studio/federation + studio/app            (Host registry для 'host' + SurfaceContainer для 'plugin', canOpenPluginSurface, Trust Gate, live auth.permissions)
```

### 2. Столп 1 — Контракт поверхностей (`host` и `plugin`)

#### 2.1. Два типа провайдеров (фикс для `studio-core`)

```ts
export type StudioSurfaceProvider = 'host' | 'plugin';
export type StudioSurfacePlacement = 'inline' | 'inspector' | 'both';

export interface StudioSurfaceEntry {
  id: string;
  entry: string;
  placement: StudioSurfacePlacement;
  /** Обязательная версия контракта props (правило: только точное совпадение major). */
  propsVersion: number;
  requiredPermissions?: readonly string[];
}

export interface StudioSurfaceDescriptor {
  schema: 'kb.studio-surface/1';
  instanceId: string;
  /** 'host' — встроенный реестр Studio Host; 'plugin' — MF-бандл доверенного плагина. */
  provider: StudioSurfaceProvider;
  /** Для 'plugin' — ID плагина; для 'host' — 'studio-core'. */
  ownerId: string;
  surfaceId: string;
  propsVersion: number;
  placement: 'inline' | 'inspector';
  /** Сериализуемые данные (<= 64 KB, глубина <= 8, без секретов). */
  props: Record<string, unknown>;
  /** Типизированный fallback без произвольных внешних URL. */
  fallback: {
    title: string;
    summary: string;
    destination?: StudioNavigationDestination; // напр. { kind: 'logs', query: ... } | { kind: 'route', path: '/p/...' }
  };
}
```

- В `StudioConfig` и `StudioPluginEntryV2` (`core/plugin-contracts/src/manifest.ts`, `studio.ts`) добавляется **только** опциональное `surfaces?: StudioSurfaceEntry[]` — **0** агент-специфичных полей (`agentChat` и `intents` удалены).
- **Обязательная проекция в [`shared/http/src/plugin-registry-routes.ts:404–457`](../../shared/http/src/plugin-registry-routes.ts)** (`manifestToStudioRegistryEntry`) — валидирует `surfaces`, фильтрует по правам вызывающего и отдаёт их в `StudioRegistryV2`.
- Навигация поддерживает **typed Studio destinations**, включая реальный маршрут Logs **`/observability/logs`** ([`studio/app/src/modules/observability/paths.ts:5`](../../studio/app/src/modules/observability/paths.ts)), `/p/*`, `/admin/*`, `/settings/*`.

#### 2.2. Нормативная матрица владения, прав продюсера, жизненного цикла и видимости

- **Привязка продюсера к разрешённым поверхностям (fail-closed):** каждая доверенная точка выпуска (`builtin` MCP tool / Host evaluator / зарегистрированный плагин-владелец) имеет явный allowlist разрешённых `(provider, ownerId, surfaceId)`. **Внешний или сторонний MCP-сервер никогда не может выпустить поверхность с `ownerId: 'studio-core'` или от имени чужого плагина** — несовпадающий дескриптор отбрасывается до сохранения.
- **Доменная валидация `props`:** помимо общего лимита (`<= 64 KB`, глубина `<= 8`), владелец поверхности валидирует `props` по схеме конкретной `propsVersion` перед рендером.
- **Data-free fallback при отзыве/отказе доступа:** если у текущего пользователя нет прав (`403`/отзыв), `SurfaceFallbackCard` показывает **только** безданный статус («Недостаточно прав для просмотра этой поверхности» / «Плагин недоступен»), **не раскрывая** числа, имена запусков, источники логов или любые поля из `props`/`fallback.summary`.

| Семейство поверхностей | Разрешённый продюсер | Владелец ресурса | Авторизация действия | Персистентность | Отзыв / недоступность |
| --- | --- | --- | --- | --- | --- |
| `PluginActivationCard` | Host post-turn evaluator (`built-plugin.ts`) | Marketplace / Host | `local-admin` + `marketplace:trust` | Snapshot review + live re-check перед `link`/grant | При изменении сборки — старый review инвалидируется (`S-468.12`); в `secured` — data-free fallback |
| `WorkflowDraftCard` | Built-in MCP tool или Host evaluator | `services/workflow` | `workflows:write` для save; отдельное право для manual run | Revision-bound draft ref (`baseDocumentHash` + `finalDigest`) | При конфликте ревизии — `409`; при правке — сброс approval |
| `WorkflowRunCard` | Built-in MCP tool (`kb-labs`) | `services/workflow` | `workflows:read`; replay/run — `workflows:write` | Ссылка на immutable `runId` | При удалённом/запрещённом ране — data-free fallback |
| `LogSummaryCard` | Built-in MCP tool (`kb-labs`) | `observability` / Host | `project-log-summary:read` / права Logs | Ограниченный срез (без сырых сообщений) | При отзыве права — data-free `403` fallback (без счётчиков/источников!) |
| `McpProposalCard` / `TriggerProposalCard` | Host proposal (`ADR-0068`, `ADR-0071`) | **Activity Center** | См. разделённые строки RBAC в Part I §6 | Живой `proposalId` + `version` (CAS) | Истечение / отзыв / решение → read-only settled статус |
| `AdapterSetupCard` | Post-turn / Host evaluator | Platform adapters (`ADR-0066`) | `platform-settings:write` + owner step-up | Staged vs active revision | Чёткая индикация staged vs active, без скрытого restart |

#### 2.3. Сквозной транспорт `UIOutput` + ссылок и `_meta.kbSurface` (без цикла зависимостей!)

1. **Базовый канал по умолчанию (`UIOutput` + domain-owned relative links, работает без кастомных MF-виджетов):**
   - [`services/mcp/app/src/mcp/request-handler.ts:27–43`](../../services/mcp/app/src/mcp/request-handler.ts) уже кладёт `UIOutput[]` внутрь `structuredContent` (отдельно от текстового `content`).
   - [`core/platform/src/adapters/mcp.ts:55`](../../core/platform/src/adapters/mcp.ts) и [`core/runtime/src/adapters/mcp-client-adapter.ts:916–933`](../../core/runtime/src/adapters/mcp-client-adapter.ts) пробрасывают ограниченный `structuredContent` и непрозрачное `meta?: Record<string, unknown>` **без** импорта `@kb-labs/plugin-contracts`.
   - [`plugins/agents/src/mcp/client/mcp-tool-pack.ts:449–471`](../../plugins/agents/src/mcp/client/mcp-tool-pack.ts) (сейчас извлекающий **только** текст!) расширяется так, чтобы отдельно сохранять валидированные `ui?: UIOutput[]` и относительные `destination`-ссылки (allowlist: `/p/*`, `/observability/logs`, `/admin/*`, `/settings/*`) на `ToolUseStep` для рендера, истории и replay — **не** засоряя model-facing текст.
2. **Opt-in канал кастомных поверхностей (`_meta.kbSurface`):**
   - [`services/mcp/app/src/mcp/request-handler.ts:27–43`](../../services/mcp/app/src/mcp/request-handler.ts): `mcpToolSuccessWithSurface` кладёт провалидированный `_meta.kbSurface` отдельно от model-facing `content` и `structuredContent`.
   - `core/platform` и `core/runtime` переносят **непрозрачное ограниченное** `meta?: Record<string, unknown>` (цикл зависимостей исключён!).
   - **Привязка продюсера к регистрации инструмента (НЕ к одному `serverId`!):** общий built-in MCP-сервер обслуживает несколько продюсеров, поэтому `ownerId` выводится сервером из **доверенной регистрации и dispatch-метаданных конкретного инструмента**, а не из общего `serverId` или аргументов.
   - [`plugins/agents/src/mcp/client/mcp-tool-pack.ts:426–455`](../../plugins/agents/src/mcp/client/mcp-tool-pack.ts): проверяет привязку `(registeredToolProducer) → (provider, ownerId, surfaceId)`, валидирует `meta.kbSurface` через `validateSurfaceDescriptor` из `@kb-labs/plugin-contracts` и сохраняет в историю шага (`surfaces?: StudioSurfaceDescriptor[]`).

#### 2.4. Модель доказательств завершённого хода (для post-turn исходов, `S-468.11–14`)

Вместо абстрактного «передать изменённые файлы в `POST /v1/studio/turn-outcomes`» фиксируется строгий контракт:
- **Существующий поток `LocalPluginOffer.tsx` + `built-plugin.ts` сохраняется без удаления до тех пор, пока замена не пройдёт те же поведенческие кейсы `S-468.12–14`.**
- Модель доказательств (`CompletedTurnEvidence`):
  - **Владелец записи:** `@kb-labs/agents` / Host (после терминального согласования хода с защитой от гонок `S-468.11` — более старый `runId` не может перезаписать терминальный исход нового).
  - **Состав:** `projectId`, `sessionId`, `runId`, `turnId`, `workspaceMode`, `startedAt`, `completedAt`, упорядоченный список шагов записи/сборки с подтверждёнными `exitCode`, каноническими относительными путями и digests артефактов.
  - **Стабильный ID исхода:** `outcomeId = hash(projectId, sessionId, turnId, evaluatorId, artifactPath, artifactDigest)`.
  - **Повторное открытие истории:** проверяет актуальный статус на Host (живой `linked`/`ready`, изменения после сборки, отсутствие symlink escape); устаревший review требует свежего решения.

#### 2.5. `SurfaceContainer` (без ложных обещаний про sandbox)

- Удерживает скелетон при `auth.isProjectPermissionsLoading` и загрузке `RegistryV2` (`plugin-page-v2.tsx`, `S-403.4`).
- Для `provider === 'host'` — ищет компонент во встроенном **Host Registry** (`studio/app`).
- Для `provider === 'plugin'` — fail-closed проверка по **живым `auth.permissions`**: установка/активность в `projectId`, Trust Gate, `surfaceId` + точное совпадение `propsVersion`, `plugin:ownerId:access` + `requiredPermissions`.
- **Важно:** Module Federation и `SurfaceHostBridge` — это механизм рендера **доверенного одобренного кода** и API взаимодействия (не изолированный sandbox против вредоносного JS плагина).
- `SurfaceHostBridge.sendFollowup(prompt)` в v1 **строго draft-only** (снижает риск косвенного prompt-injection исполнения, не претендуя на его полное устранение).

### 3. Столп 2 — CLI-харнессы и `ADR-0065`

- `GET /v1/plugins/agents/backends` остаётся пассивным (`S-413.4`).
- `POST /v1/plugins/agents/backends/:id/verify` — **local-only** контракт платформы (loopback-verified `local-admin` по `decisions.md:127–131` + существующие origin/CSRF-защиты, таймаут `10s`, статусы `ready | needs_login | unavailable | error`). В `securedMode` и для `kbl_pat_*` — `403`.
- **`ADR-0065` (`configSection: 'agents'` уже объявлен в `manifest.ts:168`):**
  - Используем стандартный revision-aware API `GET/PATCH /api/v1/plugins/settings` (`expectedRevision`, `409 KB_CONFIG_CONFLICT`).
  - Добавляем в `manifest.ts` `settings: { schema, userOverridable: ['backends.defaultBackend', 'backends.onboardingDismissed'] }` **рядом** с существующим `studio.settings`.
  - **Приоритет разрешения раннера:** `явный выбор в чате` → `пользовательский default (ADR-0065)` → `политика проекта / дефолт 'native'`.
  - Навыки, политики одобрений и MCP-серверы остаются **entities/policy** в своих хранилищах (`ADR-0065:43–68`).
  - Автоматизации (`AutomationPrincipal`) никогда не наследуют личный `defaultBackend` пользователя (`ADR-0065:83–96`).

### 4. Столп 3 — Сессии, владение, чистый diff и `StudioAttention`

- **Сохраняем существующий контракт `GET /sessions/:id/changes`** ([`routes.ts:66–76`](../../plugins/agents/src/contracts/routes.ts), [`list-file-changes-handler.ts:12–46`](../../plugins/agents/src/rest/handlers/list-file-changes-handler.ts), [`manifest.ts:721–747`](../../plugins/agents/src/manifest.ts)) как историю изменений по ходам.
- **Добавляем отдельный агрегированный контракт `GET /sessions/:id/net-diff`:** сравнивает **начальное и финальное состояние** каждого файла (файл, правленный 5 раз и возвращённый к исходнику, даёт `0` net changes). Явно определяет: `reverted`, `deleted+recreated`, `external edits` (конфликт), `binary files`, `worktree apply`.
- **Происхождение и владение (`AgentSessionInfo`, No-Legacy):** добавляем обязательные серверные `ownerUserId` и `origin: { kind: 'studio' | 'cli' | 'workflow' | 'trigger' | 'subagent'; refId?; label?; destination? }`, а также `waitingApproval?`, `workspace?`, `diffStats?` **до** включения удаления (`DELETE /sessions/:id`). Поддержка миграции старых pre-rethink сессий и специальный статус `'unknown'` не требуются.
- **`GET /v1/plugins/agents/workspace-context`:** read-only ветка, `dirtyFiles`, `instructionsCount`, `enabledSkillsCount`, `mcpServers`, `llmReady`, `defaultBackend` (без секретов и абсолютных host-путей).
- **`StudioAttention` ([`core/plugin-contracts/src/studio.ts:95–101`](../../core/plugin-contracts/src/studio.ts)):** сохраняем существующий контракт `{ label, localized }`, меняем **источник проекции** в `Attention.ts` на actionable-блокеры (`waitingApproval`, `failed`, `interrupted` — с явными правилами acknowledgment/clear при открытии или решении). Пассивные `running` и обычные `unread` не зажигают глобальную точку.

### 5. Авторский DX, хуки и эргономика прав

#### 5.1. Эргономика прав (RBAC DX)

- **Единый helper в [`studio/app/src/utils/plugin-access.ts`](../../studio/app/src/utils/plugin-access.ts):** добавляем `canOpenPluginSurface(plugin, surfaceId, permissions)` рядом с `canOpenPluginPage()` — переиспользует ту же проверку Tier-1 (`plugin:<id>:access`) и разворот коротких Tier-2 slug-ов.
- **Авто-allowlist продюсера без центрального реестра:** плагин `P` автоматически может выпускать из своих MCP-инструментов только **собственные** поверхности (`provider: 'plugin', ownerId: P` и `surfaceId`, объявленный в его `manifest.studio.surfaces`); `provider: 'host'` (`'studio-core'`) зарезервирован строго за платформой.
- **Декларативные guards и Tier-2 права в `plugins/agents/src/manifest.ts`:** переводим новые/чувствительные маршруты (`POST /backends/:id/verify`, `DELETE /sessions/:id`, `GET /sessions/:id/net-diff`, `GET /workspace-context`) с `security: ['none']` на явные декларации прав и типа принципала; добавляем Tier-2 `run` и **`sessions-delete`** (валидный slug по `PLUGIN_CAPABILITY_SLUG_PATTERN` в `core/contracts/src/permissions.ts:89` — **без** двоеточия!) рядом с `shell-exec`, `fs-write`, `mcp-manage` для чистого разделения ролей, согласованного с матрицей Part I §6.

#### 5.2. Минимальный SDK DX (обобщается в Wave 4 после Wave 3)

- **Для 90% случаев:** стандартный `UIOutput` + безопасная относительная ссылка на свой маршрут домена (ноль нового MF-кода).
- **Для opt-in кастомных поверхностей (только 4 примитива, без DSL и без знания об агентах):**
  - `defineStudioSurface({ id, propsVersion, requiredPermissions, propsSchema })` — единая Zod-схема для сервера и UI;
  - `attachSurface(surfaceDef, props, fallback)` — серверный хелпер с проверкой типов, `<= 64 KB`, глубины `<= 8` и автоподстановкой `ownerId`/`propsVersion`;
  - `useStudioSurface(surfaceDef)` — типизированные `props`, `placement`, `readOnly`, `openInInspector`, `closeInspector`, `onAction` (в чате маппится на draft-only вставку), `navigate` (typed `StudioNavigationDestination`);
  - `<UISurfaceSlot descriptor={...} />` — единая точка монтирования с `SurfaceFallbackCard`.
- **Build / Lint / Test DX:** авто-генерация MF `exposes` из `manifest.studio` (`pages` + `panel` + `surfaces`), статический чек в `kb-devkit` (`studio-standards`: существование `entry`, наличие `propsVersion`, запрет чужих `plugin:<other>:*` и импортов `studio/app`), тестовый хелпер `renderStudioSurface()` в `@kb-labs/shared-testing`.

#### 5.3. Локальные хуки внутри `plugins/agents` (не засоряют общий SDK)

Декомпозируем 1215-строчный [`AgentsPage.tsx`](../../plugins/agents/src/studio/pages/AgentsPage.tsx) в `plugins/agents/src/studio/hooks/`:
- `useAgentHarness()` — discovery, `verify`, `ADR-0065` `defaultBackend` / `onboardingDismissed`, pre-send состояние и блокеры;
- `useWorkspaceContext()` — ветка, `dirtyFiles`, `AGENTS.md`/skills/MCP summary, `llmReady`;
- `useAgentInspector()` — URL-синхронизация `?inspector=changes|plan|runs|context|surface:<id>`;
- `useAgentPopoverMutex()` — единый `activePopover`;
- `useAgentHotkeys()` — локальные Tier-B шорткаты (`⇧Tab` только в textarea, `⌘N`, `⌘.`, `Esc` только закрытие).

---

## Часть IV. Продуктовые кейсы, ADR-0073, волны внедрения и 4-gate приёмка

### 1. Обновляемые и новые продуктовые кейсы

- **Обновить:** `S-364` (вкл. `S-364.37` независимость Plan/Access и сохранение черновика), `S-365`, `S-368` (вкл. `S-368.3–4`), `S-374` (`S-374.1`, `S-374.9`), `S-413` (`S-413.2`, `S-413.4–6`), `S-468` (**полный охват**: `S-468.1`, `S-468.2`, `S-468.3`, `S-468.8` [adapter consumer], `S-468.9` [Logs investigation], `S-468.10`, `S-468.11`, `S-468.12`, `S-468.13`, `S-468.14`).
- **Создать (`S-475`..`S-487`):**
  - `S-475` — `Codex CLI` discovery → `verify` → `ADR-0065` persistence, все блокеры `S-468.2`, сосуществование с API-ключом, таймаут/идемпотентность, изоляция по проектам и честные возможности раннера.
  - `S-476` — `Sessions Hub` ownership/origin, CRUD (`Rename`, `Search`, `Archive`/`Restore`, `Pin`, unread) и удаление (`sessions-delete`, `409` на активном запуске, `kb agent sessions list|show|archive|restore|delete` отдельно от `kb agent history list`).
  - `S-477` — `net-diff` сессии (5 правок + откат = 0 изменений, удаление/пересоздание, внешние правки, бинарники), полный жизненный цикл `worktree` (`sourceRef`, изоляция MCP, apply/conflict/discard) и CLI `diff`/`rollback --session-id`.
  - `S-478` — `<UISurfaceSlot>` (`host` + `plugin` провайдеры, `shared/http`, `core/platform`/`core/runtime` `_meta.kbSurface`, `propsVersion`, отзыв прав на лету, link injection hardening, draft-only `SurfaceHostBridge`).
  - `S-479` — Workflow draft lifecycle (`Proposed → Reviewed draft → Explicit final-digest approval [с инвалидацией при правках] → Saved revision → Authorized manual run`, диагностика невалидного YAML/`needs`/циклов, `409` merge conflict, `Replay original / Run again / Rerun from here`).
  - `S-480` — Миграция `PluginActivationCard` с сохранением паритета `S-468.12–14`, `CompletedTurnEvidence`, гонки ходов (`S-468.11`) и `AdapterSetupCard` (`ADR-0066`).
  - `S-481` — `LogSummaryCard` (`/observability/logs`, `UIOutput` + безопасная ссылка, empty/truncated/denied) и опциональный Shell handoff текущего URL в новый черновик (с отменой, активным фоновым запуском и без кросс-плагиновых хуков).
  - `S-482` — `Sessions Hub` `origin`, human handoff (`parentSessionId` без подмены `AutomationPrincipal`/`AutomationGrant`) и сквозной цикл `CLI ↔ Studio ↔ CLI`.
  - `S-483` — Негативные RBAC и security-кейсы (`viewer`, кастомные роли `run`/`sessions-delete`, `org-member`/`guest`, `kbl_pat_*`, `kbl_app_*`, `AutomationPrincipal`, `plugin:P:access`, cross-project, защита от утечки секретов/путей и CSRF).
  - `S-484` — Редизайн Studio (`/p/agent`), `Right Inspector` (вкл. empty states, сброс при смене чата и глубокий `Context`/`/compact`), длинный стриминг (`TodoWrite`, scroll-up), вложения/drag-drop/paste, `/` и `$` пикеры и настройки проекта.
  - `S-485` — Сквозной CLI `kb agent ...` (`run` TTY/`--json`/stdin/сигналы/`--timeout=124`, `backends`, `sessions`, `slash run`, `trace`, `quality report show`).
  - `S-486` — Мультитаб-консистентность, устойчивость к сбоям (`500`/`503`, WS reconnect/backoff, рестарт хоста, `401` re-auth с сохранением черновика, гонки двойной отправки и `Stop`).
  - `S-487` — Паритет RU/EN i18n (плюрализация, ноль смешанных строк), стресс-данные (`100`-символьные заголовки, широкие таблицы, `50+` сессий, `100+` навыков/инструментов), клавиатурная доступность, `aria-live` и zoom `200%`.

### 2. Design Rulings #1–#5 (после ревью `gpt-6.3-astra`)

| # | Решение | Статус после Astra | Принятая редакция |
| --- | --- | --- | --- |
| **1** | `Codex CLI` в первой волне, `Claude Code CLI` позже | **APPROVE** | Скрываем нереализованные стабы; `Claude` получает отдельный паритет-гейт в Wave 4 |
| **2** | `Архивировать` vs `Удалить сессию` | **REVISE → учтено** | Сначала вводим ownership, `origin`, retention и кейс `S-476`; исторические сессии `'unknown'` защищены от удаления разработчиком |
| **3** | Лёгкий `WorkflowDraftCard` + один холст `ADR-0072` | **APPROVE WITH CHANGES → учтено** | Сохраняем step-spine без второго графа; жёстко разделяем `Proposed → Reviewed draft → Explicit final-digest approval (с инвалидацией) → Saved revision → Authorized manual run` |
| **4** | Actionable глобальный `Attention.ts` | **APPROVE WITH CHANGES → учтено** | Сохраняем контракт `StudioAttention`, убираем пассивные `running` из `Требует внимания`, задаём acknowledgment/clear |
| **5** | Размещение `Connect external agent` (`S-413.2`) | **APPROVE** | Пустое состояние `/p/agent` + `Настройки агента`, не в панели композера |

### 3. Пять компактных вертикальных волн внедрения (по рекомендации Astra)

| Волна | Содержание | Критерий выхода |
| --- | --- | --- |
| **Wave 0 — Контракты** | `ADR-0073`, кейсы `S-475`..`S-487`, обновление `S-365` (с сохранением `S-364`/`S-374` без регрессии до появления test claims), матрица принципалов, `origin`/ownership, settings & evidence модели | Все P0-решения зафиксированы, `qa cases validate --json` зелёный |
| **Wave 1 — Ежедневный цикл кодинга** | `Codex CLI` onboarding (`verify` + `ADR-0065`), чистый композер (независимые `Plan` + `Access`, `workspace-context`), сохранение черновика, RU i18n, все P0/P1 фиксы вёрстки | Свежая установка → успешный `Ask`-ход в `Codex` и follow-up (`S-468.1`, `S-468.2`, `S-413.5`) |
| **Wave 2 — Ревью и восстановление** | `Right Inspector`, `GET /sessions/:id/net-diff` (исторический `/changes` сохранён), reconnect reconciliation (`S-468.11`), actionable `Attention.ts`, единая `AgentGateCard`, удаление после ownership (`S-476`) | Инспекция и восстановление работы без потери состояния диалога |
| **Wave 3 — Первые экосистемные исходы** | Рендерим **существующим** `LocalPluginOffer` (`S-468.12–14`, до паритета в Wave 4) + `UIOutput`/относительными ссылками (с минимальной host-local карточкой без преждевременного обобщения SDK): `WorkflowDraftCard` handoff (`ADR-0072`, `S-468.10`), `LogSummaryCard` (`/observability/logs`, `S-468.9`) + опциональный Shell URL handoff, и `AdapterSetupCard` consumer check (`S-468.8`, `ADR-0066`) | Реальные consumer-пути: плагин (`S-468.12–14`), workflow (`S-468.10`), расследование логов (`S-468.9`) и адаптер (`S-468.8`) зелёные без моков |
| **Wave 4 — Обобщение** | Обобщённый `UIOutput` + opt-in `<UISurfaceSlot>` (`host` + `plugin`, `shared/http`, `core/platform`, `core/runtime`, `mcp-tool-pack`, `defineStudioSurface`/`useStudioSurface`, `canOpenPluginSurface`, DevKit/Test DX), хаб автоматизаций (`origin` + handoff), `ClaudeCodeCliRunner` | Несколько независимых продюсеров работают через общий контракт без правок `@kb-labs/agents` |

### 4. Обязательная 4-Gate приёмка каждой волны

1. Product Design Review (JTBD, режимы, 4 принципала, операционный RBAC).
2. Visual UI/UX Review на реальных скриншотах (`1440×900`, `834px`, `390×844`, Light/Dark, RU/EN, 6 состояний).
3. Zero-Mock Full-Path E2E / `kb-journey` (включая `S-468.1/2/3/8/9/10/11/12–14` и `S-413.4–6`).
4. Независимое ревью `codex exec --sandbox read-only -m gpt-6.3-astra` до явного `APPROVE`.

---

## Review Log

### Проход 1 — Codex CLI (`gpt-6.3-astra`), read-only

- **Вердикт:** **REVISE** (`4 P0`, `9 P1`, `4 P2`).
- **Оценка Astra:** Product/JTBD `8/10`, Interaction `7/10`, Plugin architecture `6/10`, Governance/Security `5/10`, Readiness `5/10`.
- **Ключевые изменения в v2 (17/17 находок закрыты):**
  - **P0.1:** разделён жизненный цикл workflow (`Proposed → Reviewed draft → Saved revision → Authorized manual run`) и 3 команды replay (`ADR-0072`).
  - **P0.2:** 4-принципальная матрица (`Human operator`, `PAT`, `Platform App`, `AutomationPrincipal`) + handoff как связанный диалог без подмены `AutomationGrant` (`ADR-0071`).
  - **P0.3:** нормативная таблица владения поверхностями; MF/bridge не выдаются за security sandbox (`ADR-0061:30`); убрано завышенное обещание про полное устранение prompt-injection.
  - **P0.4:** явная модель `CompletedTurnEvidence`, стабильный `outcomeId`, reopen/reconnect reconciliation (`S-468.11–14`); старый `LocalPluginOffer` сохраняется до паритета.
  - **P1.1:** добавлены `core/platform/src/adapters/mcp.ts:55` и `core/runtime/src/adapters/mcp-client-adapter.ts:916–933` в сквозной транспорт `_meta.kbSurface`.
  - **P1.2:** добавлена проекция `shared/http/src/plugin-registry-routes.ts:404–457`, обязательный `propsVersion`, и `agentChat: { pageId, query? }` по образцу `settings`.
  - **P1.3:** разделены `provider: 'host' | 'plugin'`; исправлен маршрут Logs на реальный `/observability/logs` (`paths.ts:5`).
  - **P1.4:** локальный `verify` выровнен с `decisions.md:127–131`; разделены `discovery/readiness/execution/preference`; карточка переименована в «Обнаружен Codex CLI».
  - **P1.5:** revision-aware `/api/v1/plugins/settings`, приоритет раннера, `Позже` (session-only) vs `Больше не показывать` (`ADR-0065`).
  - **P1.6:** операционная таблица RBAC по `permissions.ts`, `roles-store.ts`, `manifest.ts` (`shell-exec`/`fs-write`/`mcp-manage`) и Activity Center.
  - **P1.7:** владение/происхождение/retention вынесены до `DELETE /sessions/:id`, создан `S-476` (убрана ошибочная привязка к `S-413.3`), исторические сессии `'unknown'`.
  - **P1.8:** сохранён существующий `GET /sessions/:id/changes` (история) + добавлен `GET /sessions/:id/net-diff`.
  - **P1.9:** полный жизненный цикл `useOpenInAgent` draft-handoff (отмена, сохранение черновика, `evidence attachment`, return nav).
  - **P2.1–P2.4:** независимые `Plan` и `Access`; существующий контракт `StudioAttention` без пассивных `running`; `Esc` только закрытие, `⇧Tab` только в композере; полный охват `S-468.1/3/8/9/11/14`, `S-413.6` и `ADR-0066`.
  - **Sequence:** 3 крупные фазы разбиты на **5 компактных вертикальных волн** (`Wave 0..4`).

### Проход 2 — Codex CLI (`gpt-6.3-astra`), read-only

- **Вердикт:** **REVISE → v2.1** (`12/17` находок закрыто, осталось 5 точечных исправлений; *«No broader redesign is needed. Retain the five waves and existing design rulings. A focused v2.1 addressing these five items should be sufficient for approval.»*).
- **Все 5 правок внесены в v2.1:**
  1. **P0 — Цикл зависимостей устранён:** `core/platform/src/adapters/mcp.ts` переносит **непрозрачное** `meta?: Record<string, unknown>` без импорта `@kb-labs/plugin-contracts`; типизация и `validateSurfaceDescriptor` живут выше в `core/plugin-contracts` / `plugins/agents`.
  2. **P0 — Полномочия продюсера поверхностей:** явный allowlist `producer → (provider, ownerId, surfaceId)`, доменная валидация `props` по `propsVersion` и **data-free** `SurfaceFallbackCard` при отзыве/отказе доступа.
  3. **P1 — Финальный digest в Workflow lifecycle:** добавлен шаг `Explicit final-digest approval` с автоматической инвалидацией при существенных правках и отдельным одобрением расширения прав (`ADR-0072:218–229`).
  4. **P1 — Разделённый RBAC:** разделены строки `MCP server proposals/mutations` (точное соответствие `ADR-0067:38`: `plugins:write ∨ platform-settings:write` для `project`), `trigger proposals` (`ADR-0071`) и `ToolApprovals`.
  5. **P2 — Корректный маппинг `S-468.9` vs `S-468.8`:** Logs investigation привязан к `S-468.9`, а `AdapterSetupCard` consumer check — к `S-468.8` (оба включены в Wave 3 и 4-gate приёмку).

### Проход 3 — Codex CLI (`gpt-6.3-astra`), read-only (на v2.2)

- **Статус Pass 2 проверок:** **5 / 5 `PASS`** (цикл зависимостей, allowlist/validation/data-free fallback, `ADR-0072` final-digest approval, разделённый RBAC, маппинг `S-468.9`/`S-468.8`).
- **Упрощение v2.2:** снятие `useOpenInAgent`/`agentChat`/`intents`, обезличенный `StudioSurfaceDescriptor`, Shell URL handoff и локальные хуки — **`PASS`**; отмечены 3 точечные P1-доводки и 2 консистентных уточнения (**все внесены в v2.3**):
  1. **P1 — Транспорт `UIOutput` по умолчанию:** явно описано сохранение `ui?: UIOutput[]` и валидированных относительных ссылок из `structuredContent` через `core/platform` → `core/runtime` → `mcp-tool-pack.ts:449–471` (сейчас извлекающему только текст).
  2. **P1 — Идентичность продюсера от регистрации инструмента:** `ownerId` выводится из доверенной регистрации/dispatch-метаданных конкретного инструмента, а не из общего `serverId` built-in MCP-сервера.
  3. **P1 — Валидный Tier-2 slug:** `sessions:delete` исправлен на `sessions-delete` (`PLUGIN_CAPABILITY_SLUG_PATTERN`, `core/contracts/src/permissions.ts:89`) и согласован с матрицей удаления Part I §6.
  4. **Консистентность:** добавлен `explicit final-digest approval` в `S-479` и Design Ruling #3; в Wave 3 явно зафиксирован рендер через существующий `LocalPluginOffer` + `UIOutput`/ссылки до обобщения SDK в Wave 4.
