# Xeoncraft

Приватный десктопный клиент с текстовыми каналами, голосовыми комнатами, демонстрацией экрана и входом по инвайту. Серверный стек: Axum, SQLite, LiveKit, Caddy. Основной продакшен-сервер — публичный VPS (`https://xeoncraft.tech`), домашний стенд через Tailscale используется для локальных проверок.

## Собрать клиент

Требования: Rust из [rust-toolchain.toml](rust-toolchain.toml), Node.js 24.24.0, pnpm 11.25.0. Windows — C++ Build Tools и WebView2; macOS — Xcode Command Line Tools; пакеты Ubuntu — в [CI workflow](.github/workflows/slice-one.yml). [Требования Tauri](https://v2.tauri.app/start/prerequisites/)

```text
pnpm --dir apps/desktop/ui install --frozen-lockfile
pnpm --dir apps/desktop/ui desktop:build
```

Пакеты появляются в `target/release/bundle/` (Windows-установщик — в `nsis/`).

После изменения [логотипа](apps/desktop/ui/src/assets/xeoncraft-mark.svg):
`pnpm --dir apps/desktop/ui exec tauri icon src/assets/xeoncraft-mark.svg --output ../../../.local/branding-icons`, затем скопировать `icon.png`, `icon.ico`, `icon.icns` в [apps/desktop/src-tauri/icons](apps/desktop/src-tauri/icons).

## Запустить сервер

- **VPS (prod):** [docker-compose.prod.yml](docker-compose.prod.yml), [deploy/.env.vps.example](deploy/.env.vps.example), [deploy/backup-sqlite.sh](deploy/backup-sqlite.sh). [Инструкция](docs/05_DEPLOYMENT.md#продакшен-профиль--vps-xeoncrafttech)
- **Tailscale (dev/test):** [.env.example](.env.example). [Инструкция](docs/05_DEPLOYMENT.md#локальный-профиль--tailscale)

## Релизы и автообновление

Тег `vX.Y.Z` запускает [release.yml](.github/workflows/release.yml): проверки, при изменении сервера — сборка образа в приватный GHCR (`ghcr.io/zajjhfy/xeoncraft-server`) и деплой на VPS с предрелизным бэкапом SQLite, затем сборка и публикация подписанного Windows-установщика в `zajjhfy/xeoncraft-2`. [Порядок выпуска](docs/05_DEPLOYMENT.md#выпуск-обновлений-и-cd)

## Навигация

- [Правила и команды проверки](AGENTS.md) · [Спецификация правил](docs/AGENTS.md)
- [Карта кода и архитектура](docs/02_ARCHITECTURE.md#карта-кода)
- [Модель данных](docs/03_DATA_MODEL.md) · [Протокол REST/WS/IPC](docs/04_PROTOCOL.md) · [Развёртывание](docs/05_DEPLOYMENT.md)
