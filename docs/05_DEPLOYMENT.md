# Развёртывание и эксплуатация

## Состав стека и требования

Один [docker-compose.yml](../docker-compose.yml) запускает `server` (Axum), `livekit` (`livekit/livekit-server:v1.9.9`) и `caddy` (`caddy:2.10.2-alpine`). На VPS поверх подключается [docker-compose.prod.yml](../docker-compose.prod.yml) (`image` из GHCR, `build: !reset null`).

Требования к хосту: **Docker Engine ≥ 28.0** и **Docker Compose ≥ 2.33** (для именования интерфейса LiveKit `edge0` через `com.docker.network.endpoint.ifname`).

| Сервис | Сеть и тома |
|---|---|
| `server` | Сеть `application` (`internal: true`). Том `server-data:/var/lib/xeoncraft` (SQLite и каталог вложений `media/`). `${CHANNELS_FILE:-./deploy/channels.toml}` (read-only). Переменная `XEON_ALLOWED_ORIGINS` передаётся из `.env`. Порт наружу не публикуется. |
| `livekit` | Сети `edge` (интерфейс `edge0`) и `application`. Каталог `./deploy:/etc/xeoncraft-deploy:ro` (конфиг `/etc/xeoncraft-deploy/livekit.yaml`). RoomService (`:7880`) только внутри `application`. |
| `caddy` | Сети `edge` и `application` (статический IP `CADDY_APP_IP`, по умолчанию `172.30.77.2`, вне динамического пула `172.30.77.8/29`). Том `caddy-data:/data`. Каталог `./deploy:/etc/xeoncraft-deploy:ro` (конфиг `/etc/xeoncraft-deploy/Caddyfile`; локальный `admin 127.0.0.1:2019` для `caddy reload`). Проксирует `/api/v1/*`, `/health/ready` → `server:3000` (с `X-Real-IP` на `/api/v1/auth/redeem` и `/api/v1/ws`), `/rtc` и `/rtc/v1` (с проверкой `Origin` по `XEON_ALLOWED_ORIGINS`), `/rtc-native/rtc` (нативный Bearer без `Origin`) и соответствующие `validate` → `livekit:7880`. `/twirp` закрыт; `/rtc*` исключён из access-логов. |

Файлы окружения: [deploy/.env.vps.example](../deploy/.env.vps.example) (VPS), [.env.example](../.env.example) (Tailscale), [deploy/.env.ci](../deploy/.env.ci) (только тесты/CI).

Для обновления списка участников по событиям LiveKit использует внутренний адрес `http://server:3000/internal/livekit/webhook`. Compose передаёт ключ подписи через `LIVEKIT_WEBHOOK_API_KEY` из существующей переменной `LIVEKIT_API_KEY`. При обновлении установите новую версию `server` и пересоздайте `livekit` с обновлёнными Compose и [deploy/livekit.yaml](../deploy/livekit.yaml). Caddy этот маршрут не публикует.

Для нативной демонстрации Windows перед выпуском клиента обновите образ `server` и загрузите новый `Caddyfile`. Клиент запрашивает отдельный токен у REST API и открывает сигналинг через `/rtc-native/rtc`. Действующий маршрут WebView сохраняет проверку `XEON_ALLOWED_ORIGINS`.

## Продакшен-профиль — VPS (`xeoncraft.tech`)

- Рабочий каталог на VPS (Ubuntu 24.04): `/opt/xeoncraft`. `/opt/xeoncraft/.env` (`chmod 600`) заполняется по [deploy/.env.vps.example](../deploy/.env.vps.example):
  - `COMPOSE_PROJECT_NAME=xeoncraft`
  - `COMPOSE_FILE=docker-compose.yml:docker-compose.prod.yml`
  - `XEON_SERVER_IMAGE=ghcr.io/zajjhfy/xeoncraft-server:latest`
  - `XEON_CADDY_HOST=0.0.0.0`, `XEON_CADDY_PORT=443`, `CADDY_SITE=https://xeoncraft.tech`, `CADDY_INGRESS=direct`, `CADDY_HTTPS_PORT=8080`, `CADDY_TLS` с `disable_http_challenge` (TLS-ALPN-01 без порта 80)
  - `LIVEKIT_BIND_IP` и `LIVEKIT_NODE_IP` = публичный IPv4 VPS
  - `LIVEKIT_API_KEY=xeoncraft`, `LIVEKIT_API_SECRET` ≥ 32 случайных символа (отдельный от локального)
- Sysctl для UDP-буферов LiveKit (`/etc/sysctl.d/99-xeoncraft-livekit.conf`): `net.core.rmem_max=7500000`, `net.core.wmem_max=7500000`.
- Одноразовый вход на VPS в приватный GHCR: `echo "<GHCR_READ_PAT>" | docker login ghcr.io -u zajjhfy --password-stdin` (Classic PAT со scope `read:packages`).
- В режиме `CADDY_INGRESS=direct` лимитер `/api/v1/auth/redeem` получает `X-Real-IP` из `remote_host` сокета Caddy (клиентские `X-Forwarded-For`/`X-Real-IP` игнорируются).

| Порт | Назначение |
|---|---|
| `22/tcp` | SSH (в т. ч. CD из GitHub Actions). |
| `443/tcp` | HTTPS/WSS приложения (Caddy TLS-ALPN-01 → внутренний `:8080`). |
| `7882/udp` | LiveKit ICE UDP mux. |
| `7881/tcp` | LiveKit ICE/TCP. |
| `3478/udp` | TURN/UDP (если будет включён). |

### Автобэкапы SQLite и медиа на VPS

[deploy/backup-sqlite.sh](../deploy/backup-sqlite.sh) проверяет свободное место на диске, делает проверенный снимок SQLite через `deploy/transfer.py backup` под `flock` в `/opt/xeoncraft/backups/` (`chmod 700`/`600`), инкрементально синхронизирует неизменяемые вложения в единый каталог `/opt/xeoncraft/backups/media/` и ротирует старые снимки SQLite:
- Еженедельно (`/etc/cron.d/xeoncraft-backup`, вс 03:30 UTC, хранить 8):
  `30 3 * * 0 root /opt/xeoncraft/deploy/backup-sqlite.sh weekly 8 >> /var/log/xeoncraft-backup.log 2>&1`
- Перед каждым деплоем из CI: `/opt/xeoncraft/deploy/backup-sqlite.sh pre-deploy` (хранить 4).

## Локальный профиль — Tailscale

1. Включить MagicDNS и HTTPS Certificates на хосте и клиентах (один tailnet).
2. Скопировать [.env.example](../.env.example) в `.env`; указать `tailscale ip -4` в `LIVEKIT_BIND_IP` и `LIVEKIT_NODE_IP`, сгенерировать `LIVEKIT_API_SECRET` (≥ 32 символов). Настроить `deploy/channels.toml` до первого запуска.
3. Поднять стек и включить Tailscale Serve:

```powershell
docker compose up -d --build --wait
tailscale serve --bg --https=443 http://127.0.0.1:8080
tailscale serve status
docker compose exec -T server xeoncraft-admin invite create --uses 2
```

- **Доверенная цепочка IP (`CADDY_INGRESS=tailscale`):** Serve пишет адрес tailnet в `X-Forwarded-For`; Caddy доверяет только `TAILSCALE_PROXY_PEERS` (с `trusted_proxies_strict`) и диапазону `100.64.0.0/10` / `fd7a:115c:a1e0::/48`, перезаписывая `X-Real-IP`. При `503` на redeem проверь `remote_ip`/`client_ip` в `docker compose logs --tail 30 caddy` и при необходимости уточни `TAILSCALE_PROXY_PEERS`.
- **ICE:** LiveKit слушает интерфейс `edge0` (см. [deploy/livekit.yaml](../deploy/livekit.yaml)). При изменении конфига в простое: `docker compose up -d --no-deps --force-recreate livekit`.
- **Подсети Compose:** при смене `XEON_APP_SUBNET`/`XEON_APP_IP_RANGE`/`CADDY_APP_IP` выполни `docker compose down && docker compose up -d --wait` (том SQLite сохраняется без `-v`).

## CLI администратора (`xeoncraft-admin`)

Запуск в контейнере: `docker compose exec -T server xeoncraft-admin <команда>` ([xeoncraft-admin.rs](../crates/server/src/bin/xeoncraft-admin.rs)).

| Команда | Действие |
|---|---|
| `invite create [--uses 1] [--ttl-minutes 1440]` | Создать регистрационный инвайт. |
| `login-code create --user-id <UUID> [--ttl-minutes 15]` | Создать одноразовый код входа. |
| `users` | Вывести `UUID`, псевдоним, ник и роль всех аккаунтов. |
| `set-role --user-id <UUID> --role <founder\|admin\|member>` | Назначить роль аккаунту. |
| `sessions --user-id <UUID>` | Список сессий пользователя (`id`, `expires_at`, `revoked_at`). |
| `revoke-session --session-id <UUID>` | Отозвать сессию. |
| `backup --output <path>` / `restore --input <path>` | Низкоуровневый снимок/восстановление SQLite (`VACUUM INTO`, проверки целостности). |

При переходе на миграцию 0013 сделайте бэкап, проверьте ники через `users` и обновите клиенты вместе с сервером. Старые клиенты не распознают роль `founder`. На новой БД или при отсутствии нужного ника проверьте UUID доверенного аккаунта и выполните `docker compose exec -T server xeoncraft-admin set-role --user-id <UUID> --role founder`. Для передачи доступа сначала назначьте нового основателя. Вручную созданный через панель пользователь входит по одноразовому коду из раздела «Токены» → «Авторизация».

## Бэкап и перенос между хостами

Используй [deploy/transfer.py](../deploy/transfer.py) (на Linux — `python3`):

```text
python deploy/transfer.py backup xeoncraft-final.sqlite3
python deploy/transfer.py restore xeoncraft-final.sqlite3
```

Скрипт проверяет свободное место на томе и хосте, размещает временный файл снимка на томе `/var/lib/xeoncraft` (не в `/tmp` контейнера) и вместе со снимком SQLite синхронизирует/восстанавливает внешние файлы вложений (по умолчанию каталог `<имя>.media` рядом со снимком или явно заданный `--media-dir`).

1. На источнике останови запись (`docker compose stop server`), сними финальный снимок и сверь SHA-256 после копирования (перенеси также каталог `.media` при наличии вложений).
2. На целевом узле настрой `.env`, восстанови снимок в **новый пустой том** до первого запуска `server` (восстановление отказывается перезаписывать существующую БД), затем запусти `docker compose up -d --wait`.
3. Проверь `/health/ready`, `/api/v1/server` (`server_id` совпадает), каналы, историю, WS и голос. При смене HTTPS-origin участнику потребуется войти заново по персональному коду.

## Выпуск обновлений и CD

Код — в приватном репозитории `zajjhfy/xeoncraft-1`; публичные релизы клиента и `latest.json` — в `zajjhfy/xeoncraft-2`.

### Одноразовые секреты (`zajjhfy/xeoncraft-1` → Settings → Secrets/Variables → Actions)

- **Secrets:** `TAURI_SIGNING_PRIVATE_KEY` (паблик-ключ в [tauri.conf.json](../apps/desktop/src-tauri/tauri.conf.json), локальный приватный ключ в `.local/updater-signing/xeoncraft.key`, не в Git), `RELEASES_REPO_TOKEN` (запись в `zajjhfy/xeoncraft-2`), `VPS_SSH_KEY` (Ed25519 deploy-ключ), `VPS_SSH_KNOWN_HOSTS` (`ssh-keyscan -t ed25519 xeoncraft.tech`).
- **Variables (опц.):** `VPS_HOST` (`xeoncraft.tech`), `VPS_USER` (`root`), `VPS_PORT` (`22`), `XEON_PREFILL_SERVER`, `XEON_LOCK_SERVER`.

### Процедура выпуска

1. Веди публичные заметки в [CHANGELOG.md](../CHANGELOG.md) под `## [Unreleased]`. Для готового выпуска можно сразу заполнить `## [0.9.6]` или `## [0.9.6] - 2026-12-26`. Допускаются префикс `v` и prerelease, например `## [v0.9.6-rc.1]`. Используй подзаголовки `### Новое`, короткие абзацы, списки с `-` или `*`, жирный текст и код в обратных кавычках. Весь файл входит в клиент, включая черновики.
2. Проверь план командой `python deploy/release.py --dry-run --no-push 0.9.6`. Она работает и с локальными правками, без записи файлов и проверки удалённого тега. Непустая готовая секция имеет приоритет и оставляет черновик на следующий выпуск. Иначе [deploy/release.py](../deploy/release.py) переносит черновик под пустой `## [Unreleased]` с датой UTC, заменяя пустую секцию версии, если она была. Без заметок выпуск блокируется. Для технического хотфикса доступен `--allow-empty-notes`.
3. Закоммить правки, включая заметки. На чистом дереве запусти `python deploy/release.py 0.9.6`. Скрипт синхронизирует версию в `Cargo.toml`, `apps/desktop/ui/package.json` и `Cargo.lock`, включает изменения `CHANGELOG.md` в релизный коммит, создаёт тег `vX.Y.Z` и отправляет ветку и тег в `origin`. Флаг `--no-push` оставляет коммит и тег локально.
4. [release.yml](../.github/workflows/release.yml) запускается по тегу `v*` или через `workflow_dispatch` с параметрами `notes`, `draft`, `force_server_deploy`.
   - **verify / verify-compose:** проверка совпадения версий/тега, полный набор UI/Rust/`export-ts --check`, валидация обоих Compose-конфигов и `deploy/Caddyfile`.
   - **deploy-server** собирает образ `ghcr.io/zajjhfy/xeoncraft-server` при изменении `crates/server/`, `crates/protocol/`, `deploy/server.Dockerfile` или при `force_server_deploy`. При изменении образа или конфигурации доставки workflow синхронизирует файлы в `/opt/xeoncraft` и запускает [rollout.sh](../deploy/rollout.sh) с диска через `ssh -n`. Не передавай сценарий через стандартный ввод `bash -s`. Команды Docker Compose при резервном копировании могут прочитать остаток сценария, и следующие шаги будут пропущены.
     - При изменении Compose или Caddyfile скрипт сначала проверяет конфигурацию Caddy в [контейнере без сети](../deploy/validate-caddy.yml), чтобы не занимать статический IP работающего прокси. Этот сценарий проверяет и `verify-compose` на отдельном проекте с `deploy/.env.ci`.
     - При изменении образа или Compose скрипт делает резервную копию `pre-deploy` и обновляет `server`. Изменения Compose применяются также к `livekit` и `caddy`. Новый `deploy/livekit.yaml` требует пересоздания LiveKit, новый `deploy/Caddyfile` загружается через `caddy reload`.
     - Перед проверками `https://xeoncraft.tech/health/ready` и `/api/v1/server` скрипт проверяет наличие `/rtc-native/rtc` в активной конфигурации Caddy через локальный admin API. Без этого маршрута голос может работать, а демонстрация экрана Windows не подключится.
   - **publish-windows** собирает и подписывает NSIS-установщик (`desktop:release-windows`, [tauri.release.conf.json](../apps/desktop/src-tauri/tauri.release.conf.json)). Режим `release.py --write-notes` выбирает непустой ручной ввод `notes`, затем тело секции версии без заголовка, затем строку «Xeoncraft vX.Y.Z для Windows.». Временный файл `release-notes.md` (UTF-8 без BOM, LF) используется и для `latest.json` → `notes`, и для `gh release create/edit --notes-file` в `zajjhfy/xeoncraft-2`. Сам файл в релиз не загружается. Ручной ввод не меняет встроенные в клиент заметки.

Локальная проверка правил разбора и переноса выполняется командой `python -m unittest discover -s deploy -p test_release.py`. Эту же команду запускает `verify`.
