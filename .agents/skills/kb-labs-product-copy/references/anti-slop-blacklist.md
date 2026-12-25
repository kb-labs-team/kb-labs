# Anti-Slop Blacklist & Rewrite Table (EN / RU)

> EN structural patterns adapted from `blader/humanizer` v5.0.2 (MIT) and `coreyhaines31/marketingskills` (`copywriting` v2.4.1). Extended with Russian AI tells and KB Labs examples.

## Protect first (overrides every rule below)

- Never alter direct quotations, commands, code blocks, file paths, API identifiers, numbers, or declared conditions/limits.
- Preserve the author's real reactions, edge, humor, and deliberate fragments when editing existing drafts.
- Never turn an ordinary fact into a dramatic sequence or invent a closing moral.

## A. Staging instead of stating

1. **Not X but Y / Не просто X, а Y:** *"It's not just a faster tool, it's a workflow upgrade."* → State Y directly with the reason. Keep only when both halves tell the reader a real distinction (*"We didn't lose the backups. We lost the encryption keys."*).
2. **One-line closer morals:** Cut `"That is the real win."`, `"Let that sink in."`, `"This matters because…"`, `"Ultimately…"`, `"В этом и есть главная ценность."`. End on the concrete result.
3. **Staged run-ups & colon reveals:** Cut `"Here's the thing:"`, `"The best part:"`, `"The result? 3x faster."`, `"I'm thrilled to announce…"`, `"Вот в чём суть:"`, `"Самое крутое:"`. Just state the fact.
4. **Pseudo-profound sayings:** Cut `"at its core"`, `"what really matters"`, `"the currency of"`, `"по сути своей"`.
5. **Arguing with no one:** Cut `"I'm not saying…"`, `"don't get me wrong"`, `"some might say"`, `"я не говорю, что…"`. Keep only real tradeoffs.
6. **Negation lists:** *"No setup call, no templates, no waiting on IT. No contract."* State what *does* happen; keep one real absence near the CTA (*"No card required"*).

## B. Rhythm, inflation, and formatting tells

7. **Forced triads:** Test whether all 3 items add distinct ideas. Cut filler adjectives (`"fast, secure, and scalable"` → pick the real fact).
8. **Em-dash chains:** Max `1` em-dash per section; **zero** in headlines, subheads, buttons, or short posts. Use periods or commas. (Keep hyphens/dashes in commands, flags, numeric ranges.)
9. **Trailing comma pile-ons:** Don't tack extra clauses onto a finished claim. End the sentence.
10. **Shallow `-ing` / деепричастные tails:** Cut *"highlighting strong execution"*, *"underscoring our commitment"*, *"обеспечивая максимальную гибкость"*. Keep only real consequences.
11. **Avoiding `is` / `are` / `has`:** Prefer *"is"* / *"has"* over *"serves as"*, *"stands as"*, *"boasts"*, *"features"*, *"выступает в качестве"*.
12. **Bold-label lists as decoration:** Turn `"- **Search:** Search now checks..."` into plain prose unless labels help compare options.
13. **Decorative headings & emoji spam:** Use sentence-case headings that help scanning. Drop decorative 🚀✨🔥 from every header.
14. **Chatbot residue & exclamation marks:** Remove `"Great question!"`, `"Hope this helps!"`, `"Готово!"`, `"Погнали!"`.

## C. Banned words (replace with the actual fact)

### English
`seamless`, `unlock`, `empower`, `supercharge`, `revolutionize`, `next-gen`, `game-changer`, `holistic`, `robust`, `leverage`, `delve`, `elevate`, `streamline`, `effortlessly`, `under one roof`, `cutting-edge`, `in the era of AI`, `best-in-class`, `world-class`, `frictionless`, `turbocharge`, `reimagine`, `future-proof`, `crucial`, `pivotal`, `landscape`, `tapestry`, `testament`, `underscore`, `showcase`, `quietly`, `additionally`, `moreover`, `furthermore`, `utilize`, `facilitate`, empty `out of the box`.

### Russian
`бесшовный`, `под одной крышей`, `нового поколения`, `в эпоху ИИ`, `раскройте потенциал`, `трансформируйте`, `мощный инструмент`, `интуитивно понятный`, `единая экосистема`, `революционный`, `повысьте эффективность`, `оптимизируйте рабочие процессы`, `максимальный контроль`, `прорывной`, `передовой`, `на новом уровне`, `без лишних усилий`, `мгновенно и просто`, `является`, `выступает`, `обеспечивает` (если можно проще), пустое `из коробки`.

## D. KB Labs Bad → Good rewrites

### Hero pitch
- **Internal jargon:** *Open-source internal developer control plane with capability-based plugin runtime and unified gateway.*
- **AI slop:** *Unlock next-gen agentic infrastructure that seamlessly empowers your team to supercharge AI workflows under one roof.*
- **Good (EN):** *Connect Claude Code, Cursor, or Codex to your repos through one local server. Ask your agent to build a plugin, approve what it can touch, and run it on your laptop or VPS.*
- **Good (RU):** *Подключите Claude Code, Cursor или Codex к своим репозиториям через один локальный сервер. Попросите агента собрать плагин, проверьте его права и запускайте на ноутбуке или своём VPS.*

### Agent permissions vs. containers
- **Toxic:** *Not a dumb container/sandbox where leaked tokens blow up prod.*
- **AI syrup:** *Containers isolate environments while our intelligent governance layer ensures calm, holistic control over every action.*
- **Good (EN):** *Containers isolate a filesystem. They don't stop a valid token inside the container from hitting production. In KB Labs, each plugin declares what it can touch, and every agent token is scoped to specific plugins.*
- **Good (RU):** *Контейнер изолирует файловую систему, но не мешает токену внутри него ударить по проду. В KB Labs каждый плагин заранее описывает доступные права, а токен агента ограничен конкретными плагинами. Контейнеры остаются опциональным слоем для чужого кода.*

### Unified Gateway (`APP_ID` + 1-line swap)
- **AI slop:** *Streamline your entire AI stack seamlessly with our robust, vendor-agnostic unified gateway.*
- **Good (EN):** *Give each service an `APP_ID` and a scoped token. LLM, vectors, storage, cache, and analytics run through one gateway. Switch OpenAI to Anthropic or SQLite to Qdrant in one config line without editing service code.*
- **Good (RU):** *Выдайте каждому сервису `APP_ID` и скоупнутый токен. LLM, вектора, хранилище, кэш и аналитика ходят через один шлюз. Замена OpenAI на Anthropic или SQLite на Qdrant занимает одну строку в конфиге. Код проектов менять не нужно.*

### Building & sharing plugins
- **AI slop:** *Effortlessly build and share cutting-edge extensions across your entire organization.*
- **Good (EN):** *Tell your agent what tool you need. It writes a plugin with CLI, Studio UI, and MCP support, then asks you to approve its permissions. Once it works, share it with a teammate in two clicks.*
- **Good (RU):** *Опишите агенту нужный инструмент. Он соберёт плагин с CLI, экраном в Studio и MCP, а потом запросит подтверждение прав. Когда всё работает, отправьте его коллеге в два клика.*

### Honest limits
- **AI slop:** *KB Labs is the only tool you'll ever need for modern software engineering.*
- **Good (EN):** *For a quick chat on a weekend prototype, Claude Code or Cursor alone is simpler. Use KB Labs when you want shared tools, permission limits, and repeatable workflows across real repos.*
- **Good (RU):** *Для быстрого прототипа на выходных хватит одного Claude Code или Cursor. KB Labs нужен, когда появляются общие инструменты, границы прав и повторяемые процессы на живых репозиториях.*
