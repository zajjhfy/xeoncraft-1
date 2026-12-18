# Xeoncraft

Приватный десктопный клиент с текстовыми каналами, голосовыми комнатами и входом по инвайту. Серверный стек включает Axum, SQLite, LiveKit и Caddy. Основной сервер работает на публичном VPS (`https://xeoncraft.tech`), а домашний стенд через Tailscale остаётся для локальных проверок.

## Собрать клиент

Версию Rust задаёт [rust-toolchain.toml](rust-toolchain.toml). CI использует Node.js 24.24.0 и pnpm 11.25.0. Для Windows нужны Microsoft C++ Build Tools и WebView2, а для macOS — Xcode Command Line Tools или Xcode. Пакеты Ubuntu перечислены в CI. [Требования Tauri](https://v2.tauri.app/start/prerequisites/) · [Конфигурация CI](.github/workflows/slice-one.yml)

```text
pnpm --dir apps/desktop/ui install --frozen-lockfile
pnpm --dir apps/desktop/ui desktop:build
```

Запускайте команды из корня репозитория. При стандартном каталоге сборки пакеты появляются в `target/release/bundle/`. Windows-установщик находится в подкаталоге `nsis/`.

Автоматический релизный конвейер настроен в [релизном workflow](.github/workflows/release.yml): при изменениях сервера он собирает и публикует образ в приватный GHCR (`ghcr.io/zajjhfy/xeoncraft-server`), обновляет основной VPS (`https://xeoncraft.tech`) с предварительным бэкапом SQLite и проверкой готовности, а затем собирает и публикует Windows-установщик в публичный репозиторий `zajjhfy/xeoncraft-2`. Подробная инструкция приведена в [разделе выпуска обновлений](docs/05_DEPLOYMENT.md#выпуск-обновлений-клиента).

После обновления [логотипа экрана сервера](apps/desktop/ui/src/assets/xeoncraft-mark.svg) сгенерируйте иконки командой `pnpm --dir apps/desktop/ui exec tauri icon src/assets/xeoncraft-mark.svg --output ../../../.local/branding-icons`. Скопируйте оттуда `icon.png`, `icon.ico` и `icon.icns` в [каталог иконок Tauri](apps/desktop/src-tauri/icons).

## Запустить сервер

Для локального тестового стенда через Tailscale начните с [.env.example](.env.example). Для основного VPS с готовым образом из GHCR используются [docker-compose.prod.yml](docker-compose.prod.yml), [deploy/.env.vps.example](deploy/.env.vps.example) и [deploy/backup-sqlite.sh](deploy/backup-sqlite.sh). Настройка адресов, первый инвайт, персональный вход, автодеплой и операции с SQLite описаны в руководстве по развёртыванию. [Основной VPS](docs/05_DEPLOYMENT.md#публичный-профиль--основной-vps-xeoncrafttech) · [Первый запуск через Tailscale](docs/05_DEPLOYMENT.md#первый-запуск-на-windows-через-tailscale) · [Резервная копия и перенос](docs/05_DEPLOYMENT.md#резервная-копия-отсечка-и-перенос)

## Продолжить работу

Для нового чата откройте корень актуальной рабочей копии и укажите задачу. При передаче через Git используйте ревизию, в которой есть нужные исходники и документация. Локальный `.env` храните отдельно.

- Точки входа и границы модулей описаны в [карте кода](docs/02_ARCHITECTURE.md#карта-кода).
- Условия правок и команды проверок собраны в [правилах работы](AGENTS.md).
- Реализация, подтверждённая приёмка и открытые проверки указаны в [статусе MVP](docs/06_MVP_SLICES.md#состояние-реализации-и-приёмки).
