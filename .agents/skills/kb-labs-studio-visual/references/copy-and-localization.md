# Copy, Tone & Localization (EN / RU)

Copy is part of the interface hierarchy. Studio should read like it was written natively by a senior product engineer in each locale — calm, direct, and free of translationese or internal plumbing.

Read this reference before writing or reviewing user-visible strings in Studio shell, platform services, or plugin pages. Pair it with [ux-hierarchy.md](ux-hierarchy.md) for where details belong (Tier 1–4), [anti-slop-blacklist.md](../../kb-labs-product-copy/references/anti-slop-blacklist.md) for EN/RU anti-slop checks, and [kb-labs-product-ux-review](../../kb-labs-product-ux-review/SKILL.md) Lens 6 for auditing rendered screens. Before changing user-visible copy or behavior backed by product cases, follow [intent-flow](../../intent-flow/SKILL.md).

---

## 1. Core Rule: Transcreation, Not Word-for-Word Translation

Adapt meaning, rhythm, and idioms for the target locale — **never** run literal word-for-word translation between English and Russian.

- Start from the user's **intent and decision**, not the English source syntax.
- Drop redundant filler words that Russian often inherits from English (`"your"`, `"please"`, `"currently"`, `"successfully"`, `"in order to"`).
- Keep one locale per screen. Never mix Russian descriptions or sidebar labels with English page titles, buttons, or empty states (except canonical technical terms below).
- Keep terminology identical across shell chrome, `404` states, dashboard cards, notifications, and settings.

---

## 2. Do-Not-Translate Technical Glossary

Keep canonical engineering terms untranslated in Russian UI and inflect surrounding words naturally. Do not invent awkward calques (`«докер»`, `«ветвление гита»` in UI chips, `«веб-крючок»`, `«канарейка»` in channel selectors).

| Canonical Term | RU UI Usage | Notes |
| --- | --- | --- |
| `Docker` | `Docker`, `Docker-образ`, `контейнер Docker` | Never transliterate as «Докер» in labels or status text |
| `Git` | `Git`, `репозиторий Git` | Keep capitalized |
| `PR` / `Pull Request` | `PR`, `Pull Request`, `Открыть PR` | Shorten to `PR` in tight chips, tables, and action buttons |
| `Commit` | `Commit` (or contextual action `Закоммитить` / `Коммит` only where product glossary standardizes it) | Prefer `Commit` in technical metadata, tables, and identifiers |
| `Branch` | `Branch` (e.g., `Branch: main`, `Создать Branch`) | Keep `Branch` where paired with Git ref names or CLI concepts |
| `CI/CD` | `CI/CD`, `проверки CI/CD` | Never expand into literal Russian calques |
| `Workflow` | `Workflow`, `Запуск Workflow` | Keep consistent with the Studio navigation section name |
| `CLI` | `CLI`, `команда CLI` | Never translate as «интерфейс командной строки» in UI microcopy |
| `API` | `API`, `ключ API`, `метод API` | Keep uppercase |
| `SDK` | `SDK`, `версия SDK` | Keep uppercase |
| `Token` | `Token`, `Токен доступа` (keep `Token` in technical config/header names, avoid mixing both on one screen) | Pick one form per view; `Token` matches `API Token` |
| `Webhook` | `Webhook`, `Настроить Webhook` | Never translate as «вебхук» or «веб-крючок» |
| `JSON` | `JSON`, `Показать JSON` | Keep uppercase |
| `YAML` | `YAML`, `файл YAML` | Keep uppercase |
| `SHA` | `SHA` (e.g., 7-char monospace `a1b2c3d` with copy) | Never wrap raw 40-char hashes on scanning surfaces |
| `npm` | `npm`, `пакет npm` | Always lowercase |
| `OIDC` | `OIDC`, `авторизация OIDC` | Keep uppercase |
| `Registry` | `Registry`, `подключить Registry` | Keep capitalized when referring to package/artifact registries |
| `Changelog` | `Changelog` (or contextual `Список изменений` in human-facing release views) | Use `Changelog` in technical release pipelines; `Список изменений` in end-user release summaries |
| `Canary` | `Canary`, `канал Canary` | Never translate as «канареечный» in channel badges or selectors |
| `Stable` | `Stable`, `канал Stable` | Keep paired symmetrically with `Canary` |

- Wrap inline CLI commands, flags, file paths, token prefixes (`kbl_pat_`, `kbl_app_`), and identifiers in `<code>` or `translate="no"` so browser auto-translate never corrupts them.

---

## 3. Product UI vs. CLI Diagnostics Boundary

Studio is a product workspace for decisions and outcomes, not a terminal wrapper glued into a browser.

| Surface | Owns | Examples |
| --- | --- | --- |
| **Primary UI (Tier 1–3)** | User outcomes, current state, scope, and clear next decision | `"Ожидает подтверждения"`, `"Опубликовано в проде"`, `"Сборка остановлена — не хватает переменной токена"` |
| **Progressive Disclosure (Tier 4)** | Raw CLI flags, exit codes, stack traces, 40-char SHAs, JSON/YAML payloads, internal error codes | Drawers, expandable `"Показать детали"` / `"Лог запуска"` sections, copyable command snippets |

- Never dump raw flags (`--non-interactive --net-offset 0`), exit codes (`exit code 137`), or error-code soup (`E_ADAPTER_HANDSHAKE_TIMEOUT`) into card titles, empty states, or primary alerts.
- Translate **cause + recovery** into human language first; offer a quiet `"Технические детали"` disclosure or copyable command for engineers who need to debug.
- Distinguish **absence**, **pending**, and **failure** honestly: never soften a failed check into `"Нет данных"` or decorate a missing configuration as `"0 ошибок"`.

---

## 4. RU / EN String Length & Pluralization

Russian copy is typically **25–35% longer** than the equivalent English string.

- **Design for expansion up front:** size chips, tabs, segmented controls, table headers, and buttons so RU labels breathe without clipping, wrapping awkwardly into two cramped lines, or collapsing to ellipsis (`Опуб…`).
- **Shorten smartly before shrinking font size:** tighten phrasing (`"Сохранить изменения"` → `"Сохранить"` when context is clear) rather than breaking the typography scale.
- **Avoid hardcoded fixed widths** on buttons, badges, or tab labels. Allow natural intrinsic width with consistent padding, and test narrow tablet/mobile viewports with RU strings loaded.
- **Never write `"5 пакет(ов)"` or `"1 файлов"`.** Use proper Slavic 3-form pluralization (`one` / `few` / `many`) via `Intl.PluralRules('ru')` or locale message catalogs:

| Count Rule | Pattern | Examples |
| --- | --- | --- |
| `one` (1, 21, 31…) | singular nominative | `1 пакет`, `21 проверка`, `1 файл` |
| `few` (2–4, 22–24…) | singular genitive | `2 пакета`, `3 проверки`, `4 файла` |
| `many` (0, 5–20, 25–30…) | plural genitive | `0 пакетов`, `5 проверок`, `12 файлов` |

---

## 5. Tone & Voice (Linear / Vercel Craft)

Aim for **calm, competent, and brief** engineering prose:

- **Direct active voice:** `"Опубликовано"`, `"Проверка не пройдена"`, `"Токен истёк"`.
- **No bureaucrat-speak or passive padding:** cut `"Операция была успешно выполнена"`, `"Производится загрузка данных"`, `"В настоящий момент отсутствует возможность"`.
- **No exclamation marks or fake enthusiasm:** never `"Готово!"`, `"Ура, ваш релиз опубликован!"`, or `"Упс! Что-то пошло не так!"`.
- **No corporate filler or guilt-tripping:** cut `"Пожалуйста, убедитесь, что вы..."` and `"К сожалению, мы не смогли..."`. State what happened and what to do next.
- **Viewport-aware wording:** never leak desktop-only phrases onto mobile (e.g., `"Закрепить в боковом меню"` on a phone with a bottom dock → `"Закрепить в доке"`).
- **Consistent verb-first actions:** buttons name the concrete outcome (`"Опубликовать"`, `"Создать PR"`, `"Повторить проверку"`), never vague labels (`"ОК"`, `"Да"`, `"Выполнить"`).

### Anti-slop gate (onboarding, empty states, modals, errors)

Cross-check user-facing flows against [anti-slop-blacklist.md](../../kb-labs-product-copy/references/anti-slop-blacklist.md):

- Avoid `"not just X, but Y"` / `"не просто X, а Y"` symmetry crutches in onboarding cards and helper text.
- Cut hype adjectives (`seamless`, `powerful`, `supercharge`, `бесшовный`, `мощный`, `революционный`).
- Avoid em-dash (`—`) chains inside titles, buttons, or short helper text (max 1 per paragraph).
- Every error surface states (1) what failed, (2) the immediate next step, and (3) a Tier 4 disclosure for raw codes/logs.

---

## 6. Bad / Good Comparison Table

| Category | Bad (literal / noisy / bureaucratic) | Good (native, calm, outcome-led) | Why it works |
| --- | --- | --- | --- |
| **Button (confirm)** | `ОК` / `Выполнить операцию` | `Опубликовать в Stable` | Names the concrete outcome and target channel |
| **Button (cancel/close)** | `Отменить действие` | `Отмена` | Concise, fits RU/EN button width budgets |
| **Status (success)** | `Операция была успешно выполнена!` | `Опубликовано` | Removes passive filler and exclamation mark |
| **Status (pending)** | `В ожидании ручного одобрения пользователем` | `Ожидает подтверждения` | Short, natural, fits badges and table cells |
| **Status (prod release)** | `Задеплоено в продакшн окружение` | `Опубликовано в проде` | Direct outcome language without bloated phrasing |
| **Status (failure)** | `EXIT_CODE=1: workflow failed` | `Проверка не пройдена` *(код в деталях)* | Keeps primary UI human; raw exit code lives in Tier 4 |
| **Release channel** | `Канареечный релиз` / `Стабильная ветка` | `Канал Canary` / `Канал Stable` | Preserves canonical do-not-translate channel names |
| **Release notes link** | `Посмотреть лог изменений (чейнжлог)` | `Changelog` *(или `Список изменений` для релиз-сводки)* | Avoids clunky transliteration; matches audience |
| **Approval prompt** | `Вы действительно хотите выполнить продвижение артефакта в релиз?` | `Опубликовать v2.4.0 в Stable?` | Short, specific, puts object and target up front |
| **Empty state (no data)** | `Здесь ничего нет!` | `Запусков Workflow пока нет` + `Запустить` | Calm, honest, pairs state with next action |
| **Empty state (dead-end)** | `Пожалуйста, выберите проект для продолжения` | `Выберите проект` *(селектор рядом)* | Eliminates filler and removes dead-end friction |
| **Error (network/auth)** | `Упс! Произошла ошибка E_AUTH_401` | `Сессия истекла. Войдите снова.` *(код в «Деталях»)* | States cause and recovery; hides raw code in Tier 4 |
| **Error (CLI leak)** | `Запустите kb release --dry-run --channel canary` | `Сначала проверьте сборку перед публикацией` *(команда в раскрываемом блоке)* | Speaks in workflow outcomes; CLI snippet is opt-in |
| **Pluralization (items)** | `Найдено 5 пакет(ов)` | `Найдено 5 пакетов` (`1 пакет` / `2 пакета` / `5 пакетов`) | Proper Slavic 3-form pluralization |
| **Pluralization (checks)** | `3 из 12 проверок завершены успешно` | `Готово 3 из 12 проверок` | Tighter rhythm for compact progress lines |
| **Technical term (PR)** | `Открыть запрос на слияние` | `Открыть PR` | Canonical term; saves horizontal space on tabs/buttons |
| **Technical term (image)** | `Пересобрать докер-контейнер` | `Пересобрать Docker-образ` | Keeps `Docker` canonical and accurate |
| **Technical term (hook)** | `Добавить новый веб-крючок` | `Добавить Webhook` | Avoids awkward literal calques |
| **Length / truncation** | `Управление конфигурацией окружений…` | `Окружения` | Designed to breathe without ellipsis on narrow viewports |
| **Mobile parity** | `Закрепить в сайдбаре` *(на мобильном экране)* | `Закрепить в доке` | Matches the actual control on touch viewports |
