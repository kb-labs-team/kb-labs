# Процесс разработки

Эта страница заменяет устаревшее описание работы с submodule. KB Labs
разрабатывается в одном Git-репозитории с единым pnpm workspace. Команды
`pnpm start` и `pnpm done`, отдельные ветки `main` в пакетах и синхронизация
указателей submodule больше не входят в рабочий процесс.

Актуальные инструкции:

- [Contributing](../CONTRIBUTING.md) — настройка, ветки, локальные проверки и pull request.
- [Справочник CI/CD](ci-cd.md) — PR gate, merge queue, push в master, Nightly и
  проверка релизов.
- [Стратегия QA-тестирования](qa/TESTING-STRATEGY.md) — выбор и запуск проверок.
- [Стандарт защитного тестирования и Zero-Mock E2E](standards/protective-testing-and-zero-mock-e2e.md) — запрет моков в `e2e/**`, обхода кнопок через `fetch()`, пустых проверок и обязательная саботаж-проверка.
- [Процесс релиза](RELEASE-PROCESS.md) — проверка и доставка release candidate.

Перед изменением пользовательского поведения сначала обновите
[продуктовый case](qa/README.md), затем тесты и реализацию.
