# Правила работы агента

Применяются ко всему монорепозиторию. Корневой `AGENTS.md` ссылается сюда.

## Порядок работы

1. Найди точку входа и тесты по [карте кода](02_ARCHITECTURE.md#карта-кода).
2. Изменения поведения, модели данных, контракта или границ модулей сверяй со спецификацией. Если меняешь решение — обнови соответствующий документ вместе с кодом.
3. Не ломай действующие сценарии. Учитывай существующие данные, повторы запросов, конкурентный доступ и частичные сбои.
4. Указывай фактически выполненные проверки.

| Документ | Содержание |
|---|---|
| [02_ARCHITECTURE.md](02_ARCHITECTURE.md) | Компоненты, карта кода, доверенные границы, клиент и голос. |
| [03_DATA_MODEL.md](03_DATA_MODEL.md) | Схема SQLite, инварианты, транзакции, локальное состояние, миграции. |
| [04_PROTOCOL.md](04_PROTOCOL.md) | REST, WebSocket, ошибки, IPC и генерация TS-типов. |
| [05_DEPLOYMENT.md](05_DEPLOYMENT.md) | VPS, Tailscale, CLI администратора, бэкапы/перенос и релизный CD. |

## Границы продукта (вне рамок)

Xeoncraft — приватный self-hosted чат/голос для одного закрытого сообщества (основной релизный таргет — Windows с автообновлением; на macOS/Linux допустимы fallback для `setSinkId()` и Wayland). Не добавляй и не закладывай абстракции под:

- несколько одновременных серверов, каталог серверов и переключение между активными сессиями;
- пароли, публичную регистрацию, сторонний OAuth и самостоятельное восстановление аккаунта;
- личные сообщения, друзей, сложные роли/права и закрытые каналы с индивидуальным доступом;
- видео с веб-камеры, вложения не-изображений и сквозное шифрование (E2EE).

## Инварианты и ограничения

- Сохраняй один активный сервер на клиент и равный доступ зарегистрированных участников ко всем каналам.
- Все DTO протокола и структуры IPC держи в `crates/protocol` с экспортом в TS через `ts-rs`. Не дублируй DTO вручную и не правь сгенерированные файлы в `apps/desktop/ui/src/generated/protocol/`.
- REST, прикладной WS и `livekit-client` работают в WebView. В Rust-слое Tauri допустимы только два сетевых исключения: `probe_server(url)` (`GET /api/v1/server`, системные TLS-корни, без редиректов и секретов, строгий разбор `ServerInfo`) и `tauri-plugin-updater` (`check_update`, `install_update` с проверкой подписи `latest.json` встроенным публичным ключом без расширения CSP).
- Токен клиента хранится в системном хранилище, в WebView — только в памяти. Не допускай секретов в репозитории, логах и постоянных хранилищах WebView (отдельно проверяй сигналинг LiveKit, где JWT может быть в query).
- Сохраняй проверку TLS, точный `connect-src` в CSP и явный allowlist CORS/WS Origin (без `Origin: null` и широких CSP). Запрещай удалённую навигацию в привилегированном WebView.
- Изменения схемы SQLite — только новой миграцией; существующие миграции неизменяемы. SQL остаётся внутри модулей `crates/server`.
- Автопроверки запускай на отдельных проектах Compose с `deploy/.env.ci`. Рабочий `.env`, продакшен-VPS, стенд Tailscale и рабочие тома трогай только по явной задаче эксплуатации.
- Пути в коде и документации считай от корня репозитория. `.local/`, `target/`, `node_modules/`, `apps/desktop/ui/dist/` — локальные артефакты.

## Проверки (Definition of Done)

Все тесты и проверки ниже запускай через MCP-сервер `context-mode` (`ctx_execute` / `ctx_batch`), чтобы не засорять контекст логами вывода.

Для правок документации проверь внутренние ссылки, якоря и упомянутые пути/команды. Для правок кода выполни команды ниже из корня репозитория (сначала `ui build`, чтобы у Tauri был `ui/dist`):

```text
pnpm --dir apps/desktop/ui install --frozen-lockfile
pnpm --dir apps/desktop/ui lint
pnpm --dir apps/desktop/ui typecheck
pnpm --dir apps/desktop/ui test
pnpm --dir apps/desktop/ui build
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
cargo run --locked -p protocol --bin export-ts -- --check
docker compose --env-file deploy/.env.ci config -q
```

После правки DTO: сначала `cargo run --locked -p protocol --bin export-ts`, затем проверки UI и `export-ts --check`. Для сборки пакета: `pnpm --dir apps/desktop/ui desktop:build`. Сквозные Compose/HTTPS/WSS smoke и восстановление SQLite — в [.github/workflows/slice-one.yml](../.github/workflows/slice-one.yml).
