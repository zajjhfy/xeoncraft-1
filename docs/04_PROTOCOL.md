# Прикладной протокол

## Общие соглашения

- Версия протокола: `PROTOCOL_VERSION = 1`. JSON по HTTPS/WSS на одном origin. Прикладной префикс — `/api/v1`; готовность — `/health/ready`; сигналинг LiveKit — `/rtc*`.
- UUID — строки; время — RFC 3339 UTC; `seq`, курсоры и `revision` — десятичные строки без ведущих нулей (`"0"` — начало). Сравниваются численно без потери точности в JS `number`.
- Защищённый REST использует `Authorization: Bearer …`, `credentials: omit`, `Cache-Control: no-store`, без редиректов.
- `GET /api/v1/server` и `GET /health/ready` доступны без заголовка `Origin` и без сессии. Остальные `/api/v1/*` проходят middleware `verify_origin` (allowlist `XEON_ALLOWED_ORIGINS`).

## REST

| Метод и путь | Доступ | Назначение |
|---|---|---|
| `GET /health/ready` | Публичный | Готовность сервера (БД и миграции). |
| `GET /api/v1/server` | Публичный | `ServerInfo { server_id, protocol_version }`. Единственный маршрут для `probe_server(url)`. |
| `POST /api/v1/auth/redeem` | Код | `purpose: "registration"` (`code`, `nickname`, опц. `display_name`, `status`, `bio`, `avatar_png`) или `"device_login"` (`code`). Возвращает `SessionGrant { token, expires_at }`. |
| `POST /api/v1/auth/logout` | Сессия | Отзыв текущей сессии. |
| `GET /api/v1/bootstrap` | Сессия | `Bootstrap { user, channels, read_states? }`. Состав голосовых комнат приходит в WS. |
| `GET /api/v1/users` | Сессия | `MemberSummary[]` всех аккаунтов (по `created_at`, затем UUID). |
| `GET /api/v1/users/{id}` | Сессия | `AccountProfile` (`404 PROFILE_NOT_FOUND`). |
| `POST /api/v1/profile` | Сессия | Обновляет `display_name`, `status`, `bio` (пустые/пропущенные сбрасываются) и опц. `avatar` (`{"action":"remove"}` \| `{"action":"replace","png":"…"}`). Возвращает `AccountProfile`. |
| `GET /api/v1/avatars/{id}` | Сессия | PNG (`no-store`, `nosniff`, `404 AVATAR_NOT_FOUND`). |
| `GET /api/v1/channels` | Сессия | `Channel[]` по `(position, id)`. |
| `POST /api/v1/channels` | `admin` | `CreateChannelRequest { name, kind }` → `201 Channel` (`403 ADMIN_REQUIRED`). |
| `PATCH /api/v1/channels/{channel_id}` | `admin` | `UpdateChannelRequest { name?, position? }` (нужно ≥ 1 поле) → `200 Channel` (`404 CHANNEL_NOT_FOUND`, `403 ADMIN_REQUIRED`). |
| `DELETE /api/v1/channels/{channel_id}` | `admin` | Удаляет канал, историю и (для `voice`) комнату LiveKit → `204`. |
| `GET /api/v1/read-states` | Сессия | `ChannelReadState[]` для всех текстовых каналов текущего аккаунта. |
| `POST /api/v1/channels/{channel_id}/read` | Сессия | `MarkChannelReadRequest { last_read_seq }` → `200 ChannelReadState` (монотонно, ≤ `latest_seq`). |
| `GET /api/v1/channels/{channel_id}/messages` | Сессия | Пагинация по `before` / `after` / `until` / `limit` → `MessagePage`. |
| `GET /api/v1/messages/search` | Сессия | Поиск по сообщениям текстовых каналов → `MessageSearchPage`. |
| `POST /api/v1/channels/{channel_id}/messages` | Сессия | `SendMessageRequest { client_message_id, body, reply_to_id?, images? }` → `201` (новая) \| `200` (идемпотентный повтор). |
| `PATCH /api/v1/channels/{channel_id}/messages/{message_id}` | Автор | `UpdateMessageRequest { body }` → `200 Message`. Без изменения текста `edited_at` не меняется. |
| `DELETE /api/v1/channels/{channel_id}/messages/{message_id}` | Автор \| `admin` | Удаляет сообщение (или только `pin_notice`, сохраняя закрепление) → `204`. |
| `POST /api/v1/channels/{channel_id}/messages/{message_id}/reactions` | Сессия | `SetMessageReactionRequest { emoji, active }` → `200 Message`. |
| `GET /api/v1/message-images/{id}` | Сессия | Исходные байты изображения (`Content-Type`, `no-store`, `nosniff`, `404 MESSAGE_NOT_FOUND`). |
| `GET /api/v1/channels/{channel_id}/pins` | Сессия | Закреплённые сообщения канала (до `50`, сначала новые по `pinned_at`, затем по убыванию `seq`). |
| `POST /api/v1/channels/{channel_id}/messages/{message_id}/pin` | Сессия | Закрепляет (до `50` на канал; при превышении `400 INVALID_REQUEST`) и создаёт `pin_notice` → `200 Message`. Повтор идемпотентен. |
| `DELETE /api/v1/channels/{channel_id}/messages/{message_id}/pin` | `pinned_by` \| `admin` | Снимает закрепление → `200 Message` (`pin_notice` остаётся в истории). |
| `POST /api/v1/channels/{channel_id}/voice-token` | Сессия | `VoiceToken { token, expires_at }`. JWT LiveKit на 120 с (`sub` = session ID, `metadata` = user ID, гранты: `microphone`, `screen_share`, `screen_share_audio`). |
| `POST /api/v1/channels/{channel_id}/screen-share-token` | Сессия и подключение к этому голосовому каналу | `VoiceToken { token, expires_at }`. JWT LiveKit на 120 с (`sub` = `screen:<session ID>`, `metadata` = user ID). Публикация `screen_share` и `screen_share_audio` без подписок и данных. `409 INVALID_REQUEST`, если голосовая сессия отсутствует в комнате. |
| `POST /api/v1/channels/{channel_id}/voice-deafen` | Сессия | `VoiceDeafenRequest { deafened }` → `204` (`503 UNAVAILABLE` при сбое RoomService/участника). |
| `POST /api/v1/channels/{channel_id}/screen-share/meta` | Сессия в этом канале | `VoiceScreenMetaRequest { title?, quality?, has_audio }` (до 1 КиБ) → `204` (`409 INVALID_REQUEST`, если сессия не в комнате). |
| `POST /api/v1/channels/{channel_id}/screen-share/preview` | Сессия в этом канале | Сырой JPEG или WebP (`Content-Type: image/jpeg` \| `image/webp`, ≤ 96 КиБ, ≤ 640 px по стороне, проверка magic bytes и декодирования) → `204`. Хранится только в памяти сервера. |
| `GET /api/v1/channels/{channel_id}/screen-share/preview/{user_id}` | Сессия | Текущий мини-скриншот стрима участника (`Content-Type`, `no-store`, `nosniff`, `404 PREVIEW_NOT_FOUND`). |
| `POST /api/v1/channels/{channel_id}/screen-share/watching` | Сессия в этом канале | `VoiceScreenWatchingRequest { streamer_user_ids }` (до 64 UUID, до 2 КиБ) → `204`. Сам стример исключается из своих зрителей. |
| `GET /api/v1/activities` | Сессия | `ActivitySummary[]` всех активных сессий на сервере. |
| `POST /api/v1/channels/{channel_id}/activities` | Сессия в этом голосовом канале | `CreateActivityRequest { kind, config? }` → `201 ActivityState`. Проверяются лимит `8` активностей на канал и отсутствие активного места игрока у пользователя в другой активности (`409 ACTIVITY_CONFLICT`). |
| `GET /api/v1/activities/{activity_id}` | Сессия в голосовом канале активности | Полный `ActivityState` (`404 ACTIVITY_NOT_FOUND`, `409 ACTIVITY_CONFLICT` вне канала). |
| `POST /api/v1/activities/{activity_id}/join` | Сессия в голосовом канале активности | `JoinActivityRequest { role?, slot? }` (или пустое тело → зритель) → `200 ActivityState`. |
| `POST /api/v1/activities/{activity_id}/leave` | Сессия | Добровольный выход из активности (в т. ч. во время 60 с grace-периода; для игрока в партии — сдача) → `204`. |
| `POST /api/v1/activities/{activity_id}/action` | Сессия в голосовом канале активности | `ActivityActionRequest { expected_revision?, action }` → `200 ActivityState` (`409 ACTIVITY_CONFLICT` при устаревшем `expected_revision` или конфликте состояния, `403 ACTIVITY_FORBIDDEN` при нарушении прав хода/слота). |
| `DELETE /api/v1/activities/{activity_id}` | Создатель (вне `playing`) \| `admin` | Закрывает активность → `204` (`403 ACTIVITY_FORBIDDEN`). |

### Управление сервером

Основатель наследует все права `admin` на каналы и сообщения. [Контракты управления](../crates/protocol/src/admin.rs) доступны по bearer-сессии.

- `GET /api/v1/admin` возвращает `AdminSnapshot` с профилями, UUID фактически подключённых через WS аккаунтов (включая невидимых) и метаданными кодов и сессий. Состояния токена — `active`, `used`, `expired`, `revoked`. Секреты и хеши в ответ не входят. Администратор не видит сессии основателя, коды на его имя и выданные им коды.
- `POST /api/v1/admin` принимает `AdminAction` (до 16 КиБ) и возвращает `AdminResult { secret }`. Секрет возвращается только при создании кода, для прочих операций значение равно null. Клиент показывает его один раз.
- Только основатель может выполнять `create_user` (ник, профиль и роль `member` или `admin`), `edit_user` (псевдоним, статус и описание), `set_role` (переключение между `member` и `admin`). Удаление (`delete_user`) и завершение всех сессий (`disconnect`) доступны для обычных участников, основателю также для администраторов. Назначение основателя доступно только через CLI.
- Обе роли могут создавать `invite` (регистрация, 1–1000 использований) и `login_code` (одноразовый `device_login` для выбранного пользователя), срок 1–43200 минут. Действия `revoke_code` и `revoke_session` принимают UUID кода или сессии. Ограничения доступа к кодам и сессиям основателя действуют и при записи. После погашения кода завершают именно выданную сессию.
- Ошибки включают `401 SESSION_INVALID`, `403 ADMIN_REQUIRED`, `403 FOUNDER_REQUIRED`, `403 PROTECTED_ACCOUNT`, `404 PROFILE_NOT_FOUND`, `404 TOKEN_NOT_FOUND` и `409 NICKNAME_TAKEN`.

### Ограничения и валидация

- **Профиль:** `nickname` — 3–32 символа `[a-z0-9_]` (хранится lowercase, конфликт → `409 NICKNAME_TAKEN`, инвайт не тратится). После `trim`: `display_name` ≤ 32, `status` ≤ 80 (однострочный), `bio` ≤ 500 (LF допустим). Пустой `display_name` = `nickname`. Аватар: Base64, статичный PNG/JPEG/WebP, ≥ 128×128, ≤ 8192 px по стороне, ≤ 24×1024² px, ≤ 8 МиБ (декодированный буфер ≤ 128 МиБ), без анимаций → нормализуется в PNG 512×512 (`400 INVALID_AVATAR`).
- **Каналы:** `name` после `trim`: 1–64 Unicode scalar без управляющих символов; `kind`: `text` \| `voice` (неизменяем). CORS разрешает `GET`, `POST`, `PATCH`, `DELETE`.
- **Сообщения:** `body` ≤ 4000 байт UTF-8 (без вложений нужен непробельный символ). `images`: до 10 Base64 (PNG/JPEG/GIF/WebP), ≤ 8 МиБ на файл, ≤ 24 МиБ на сообщение, ≤ 8192 px по стороне и ≤ 24×1024² px; в ответах только `{ id, width, height }`. `reactions`: до 20 разных канонических Unicode-эмодзи на сообщение. Закрепления: до `50` закреплённых сообщений в одном канале (`400 INVALID_REQUEST` при превышении).
- **Упоминания:** в `body` передаётся постоянный `@nickname`; UI показывает актуальный псевдоним из каталога.
- **`pin_notice`:** `kind: "pin_notice"`, `reply_to` на оригинал. Ответ/правка/закрепление/открепление/реакция на `pin_notice` → `403 MESSAGE_FORBIDDEN`.
- **Лимиты:** отправка сообщений — 5 новых сообщений за 5000 мс на `(channel_id, author_id)` (`429 RATE_LIMITED` + `retry_after` + `Retry-After`; повторы не считаются). Погашение кода — `XEON_REDEEM_ATTEMPTS` (по умолчанию 10) за 60 с по проверенному `X-Real-IP` (`503`, если IP не подтверждён; подробности в [05_DEPLOYMENT.md](05_DEPLOYMENT.md#продакшен-профиль--vps-xeoncrafttech)).

### Пагинация сообщений

- Query: взаимоисключающие `before` / `after`; `until` (включительно) только с `after`; `limit` по умолчанию `50`, максимум `100`.
- Ответ `MessagePage { messages, snapshot_seq, next_before, next_after, history_version? }`. Сообщения идут по возрастанию `seq`. `before`/`after` исключают переданный курсор. Пустой канал → `snapshot_seq: "0"`. `history_version` — непрозрачная версия ранее загруженных сообщений и связанных профилей. Клиент проверяет её даже на пустой странице `after`. Значения страниц считываются в тех же транзакциях, что и сообщения. Старые серверы могут опускать поле.

### Поиск сообщений

- `q` принимает до 256 байт UTF-8. Пробельные символы разделяют термы, каждый из которых должен встретиться в тексте как регистронезависимая подстрока. Кавычки и знаки ищутся буквально. Для термов из 1–2 символов сервер применяет Unicode-приведение регистра в Rust. Терм `крафт` также совпадает с `craft`.
- `channel_ids` и `author_ids` принимают списки UUID через запятую, до 20 уникальных UUID каждого типа. Значения одного фильтра объединяются через ИЛИ, разные фильтры и текст через И. Поиск принимает любой непустой набор критериев, включая фильтры без текста. Неизвестные UUID дают ноль совпадений по соответствующему значению. Уведомления о закреплении исключаются. История удалённых аккаунтов доступна с обезличенным профилем автора.
- `sort` принимает `newest` (по умолчанию), `oldest` и `relevant`. Хронологическая сортировка учитывает `created_at`, `seq` и `id` в одном направлении. При сортировке по релевантности сервер использует BM25 для термов в FTS5. Если все термы короткие, он ранжирует результаты по сумме числа вхождений. При равной релевантности новые сообщения идут первыми.
- `limit` принимает значения от 1 до 50 (по умолчанию 25). `offset` принимает значения от 0 до 100 000 (по умолчанию 0). Ответ `MessageSearchPage { messages, total_count, has_more, next_offset }` содержит обычные `Message`. Счётчик учитывает все совпадения. `has_more` сообщает о совпадениях за пределами страницы. `next_offset` равен `null`, если следующей страницы нет или её смещение превышает лимит.
- `400 INVALID_REQUEST` возвращается при пустом наборе критериев, неверном формате или превышении лимита, а также при `relevant` без текста. Голосовой канал в `channel_ids` даёт `403 CHANNEL_NOT_TEXT`. Для маршрута действуют обычные ошибки сессии (`401 SESSION_INVALID`) и Origin (`403 ORIGIN_FORBIDDEN`).

### Коды ошибок (`ApiError { code, retry_after? }`)

| HTTP | `ErrorCode` | Когда |
|---|---|---|
| `400` | `INVALID_REQUEST`, `INVALID_AVATAR` | Ошибка валидации запроса, изображений или аватара. |
| `401` | `SESSION_INVALID` | Нет токена, сессия не найдена, истекла или отозвана. |
| `403` | `ADMIN_REQUIRED`, `ORIGIN_FORBIDDEN`, `CHANNEL_NOT_TEXT`, `CHANNEL_NOT_VOICE`, `MESSAGE_FORBIDDEN`, `ACTIVITY_FORBIDDEN` | Недостаточно прав, чужой Origin, неподходящий тип канала или запрещённое действие в активности. |
| `404` | `PROFILE_NOT_FOUND`, `AVATAR_NOT_FOUND`, `PREVIEW_NOT_FOUND`, `CHANNEL_NOT_FOUND`, `MESSAGE_NOT_FOUND`, `ACTIVITY_NOT_FOUND` | Ресурс не найден. |
| `409` | `NICKNAME_TAKEN`, `MESSAGE_CONFLICT`, `ACTIVITY_CONFLICT` | Занят ник, конфликт повтора/удалённого `client_message_id` или конфликт состояния/доступа активности. |
| `429` | `RATE_LIMITED` | Превышена квота отправки сообщений или погашения кодов. |
| `503` | `UNAVAILABLE` | Нет проверенного IP для redeem или недоступен LiveKit RoomService. |
| `400` | `CODE_INVALID` | Неверный, просроченный, отозванный или исчерпанный код (общий код). |

## Прикладной WebSocket (`/api/v1/ws`)

JSON с полем `type`. Без query-параметров. Лимиты сервера: до `256` аутентифицированных соединений, до `16` одновременных pre-auth рукопожатий (не более `4` на один проверенный IP), входящий кадр ≤ `1024` байт, `auth` в течение `5` с, heartbeat каждые `15` с, очередь подписчика `128` событий. Коды закрытия: `1001` — пропущен `pong`; `1002` — ошибка протокола или тайм-аут `auth`; `1011` — внутренняя ошибка БД при проверке сессии; `1013` — отставание подписчика, тайм-аут БД, ошибка БД presence или исчерпание лимита аутентифицированных соединений; `4401` — недействительная/отозванная/истёкшая сессия (проверяется при открытии и на каждом heartbeat, при отзыве через HTTP соединение закрывается сразу).

| Направление | `type` | Поля и смысл |
|---|---|---|
| Клиент → сервер | `auth` | `{ token }` — первый кадр. |
| Клиент → сервер | `pong` | `{ id }` — ответ на `ping`. |
| Клиент → сервер | `presence.set_mode` | `{ mode: "online" \| "invisible" \| "do_not_disturb" }` (сохраняется в БД). |
| Клиент → сервер | `presence.set_idle` | `{ idle: boolean }` — системное бездействие соединения. |
| Клиент → сервер | `typing.start` | `{ channel_id }` — старт/продление набора сообщения в текстовом канале (TTL `6000` мс; клиент троттлит до 1 раза в ~3 с; неизвестный или голосовой `channel_id` игнорируется без обрыва WS). |
| Клиент → сервер | `typing.stop` | `{ channel_id }` — мгновенная остановка индикатора набора текущей сессии в канале. |
| Сервер → клиент | `ready` | Подписка зарегистрирована; далее идут начальные снимки и события. |
| Сервер → клиент | `ping` | `{ id }` — heartbeat. |
| Сервер → клиент | `message.created` / `message.updated` | `{ message }` (`revision` растёт на каждое изменение). |
| Сервер → клиент | `message.deleted` | `{ channel_id, message_id }`. |
| Сервер → клиент | `channel.created` / `channel.updated` | `{ channel }`. |
| Сервер → клиент | `channel.deleted` | `{ channel_id }`. |
| Сервер → клиент | `read_state.updated` | `{ read_state }` (только сессиям того же аккаунта). |
| Сервер → клиент | `member.deleted` | `{ user_id }` — удалить из каталога. |
| Сервер → клиент | `member.updated` | `{ member, profile? }`. |
| Сервер → клиент | `voice.snapshot` | `{ snapshot: { rooms, observed_at, stale } }`; у участника: `microphone_muted`, `deafened`, `screen_sharing`, опц. `screen_share: { title?, quality?, has_audio, preview_version, viewer_ids }`. |
| Сервер → клиент | `activity.snapshot` | `{ activities: ActivitySummary[] }` — приходит сразу после `ready`, `presence.snapshot` (и `voice.snapshot`, если включён голос). |
| Сервер → клиент | `activity.updated` | `{ summary: ActivitySummary, state?: ActivityState }` — детальный `state` отправляется участникам голосового канала и самой активности, остальным приходит только `summary`. |
| Сервер → клиент | `activity.closed` | `{ activity_id, channel_id, reason: "closed_by_user" \| "empty" \| "channel_deleted" }`. |
| Сервер → клиент | `presence.snapshot` | `{ online_user_ids, activity?, own_mode? }` (`invisible` скрыт из публичных полей). |
| Сервер → клиент | `typing.started` | `{ channel_id, user_id, expires_in_ms }` — участник печатает в текстовом канале (рассылается всем остальным аккаунтам, включая режим `invisible` отправителя; активные записи приходят сразу после `ready` и начальных снимков). |
| Сервер → клиент | `typing.stopped` | `{ channel_id, user_id }` — индикатор снят (по `typing.stop`, истечению TTL `6000` мс, отправке обычного сообщения не-`pin_notice`, закрытию последней активной сессии участника в канале, удалению канала или участника). |

LiveKit отправляет подписанные события на внутренний `POST /internal/livekit/webhook`. После проверки JWT и хеша тела события `participant_joined` и `participant_left` запускают внеочередную сверку через RoomService. При изменении состава Axum рассылает `voice.snapshot`. Периодическая сверка каждые 3 с подхватывает пропущенные события, mute и другие изменения публикаций.

**Восстановление:** после `bootstrap` клиент может сразу показать локальную историю канала. При открытии и после `ready` клиент буферизует события, сверяет каталог (`GET /api/v1/channels`), участников (`GET /api/v1/users`), отметки (`GET /api/v1/read-states`) и догружает сообщения от последнего непрерывного курсора. При несовпадении версии истории или если сервер не вернул версию при восстановлении, клиент перечитывает загруженный диапазон и накладывает свежие WS-события поверх REST. Пока WebSocket в состоянии `ready`, фоновый REST-опрос истории, закреплений, отметок прочтения и списка участников не выполняется. Повторное открытие списка закреплений использует список, обновляемый событиями, до следующей сверки соединения. Резервные таймеры (20 с для активного канала и открытых закреплений, 30 с для каталога участников) и догрузка по `focus`/`visibilitychange`/`online` включаются при недоступности WebSocket или незавершённой первичной загрузке. Восстановленная история не порождает уведомлений. Переподключение использует экспоненциальный backoff с jitter. Голос переподключается независимо от прикладного WS.

## IPC Tauri

Зарегистрированные команды ([build.rs](../apps/desktop/src-tauri/build.rs), типы в [native.rs](../crates/protocol/src/native.rs)):
- WebView `setup`: `setup_info`, `probe_server`, `activate_server`, `cancel_switch`, `app_version`, `check_update`, `download_update`, `install_update`.
- WebView `main`: `desktop_bootstrap`, `set_devtools`, `open_devtools`, `open_chat_link`, `remember_session`, `forget_session`, `switch_server`, `background_info`, `set_voice_shortcuts`, `set_close_to_tray`, `set_tray_voice`, `notify_chat_message`, `dismiss_notifications`, `system_idle`, `save_chat_image`, `save_theme_json`, `app_version`, `check_update`, `download_update`, `install_update`.
- WebView `main`, Windows: `pick_screen_share({ id })` открывает нативную панель и возвращает `ScreenShareSelectionInfo { title, quality, has_audio } | null`. `start_screen_share({ id, token })` использует сохранённый в Rust выбор и JWT экрана, ожидание завершается вместе с публикацией. `stop_screen_share({ id })` отменяет выбор или закрывает публикацию. Идентификатор относится к одной попытке запуска. Сырые пиксели, системные дескрипторы и PCM не проходят через IPC; только сжатые мини-превью `≤ 320×180` JPEG (≤ 64 КиБ) передаются событием `xeoncraft://screen-share-preview`.

- События Tauri → WebView: `xeoncraft://toggle-microphone`, `xeoncraft://toggle-deafen`, `xeoncraft://leave-voice`, `xeoncraft://check-updates`, `xeoncraft://update-progress`, `xeoncraft://open-notification-channel` (`NotificationChannelTarget { channel_id, message_id? }`), `xeoncraft://screen-share-notice` (`ScreenShareNotice { id, message, audio_stopped? }`), `xeoncraft://screen-share-preview` (`ScreenSharePreview { id, mime, data_base64 }`).

Команда `open_chat_link({ url })` передаёт системному браузеру адрес HTTP(S) с хостом и без логина или пароля. Навигация WebView остаётся локальной.

Команда `save_chat_image` доступна WebView `main`. Она принимает исходные байты изображения с заголовками `x-image-id` и `x-image-type` и каждый раз открывает системный диалог сохранения. Возвращает `true` после записи, `false` при отмене. Папка запоминается только после успешной записи.

Команда `save_theme_json` принимает байты JSON-объекта размером до 64 КиБ и открывает системный диалог сохранения. Возвращает `true` после записи в выбранный файл и `false` при отмене. Папка сохраняется в `theme-export-directory.json` в каталоге конфигурации приложения после успешной записи. Если папка недоступна, диалог открывается в «Загрузках» или использует системную папку по умолчанию.

Команда `refresh_app_icon_shortcuts` доступна WebView `main` в Windows. Она применяет сохранённую иконку Xeoncraft к ярлыкам текущей установки на рабочем столе, в меню «Пуск» и в папке закреплённых ярлыков панели задач. Команда возвращает число обновлённых ярлыков, число ошибок записи и признак обновления закреплённого ярлыка.

`background_info` возвращает доступность трея, сохранённый флаг `close_to_tray`, доступность глобальных хоткеев и флаг `custom_notifications_available` (`true` на Windows, `false` на macOS/Linux). Команда `set_close_to_tray({ enabled })` сохраняет флаг. `set_tray_voice({ state })` принимает `{ muted, deafened, speaking }` во время голосового соединения и `null` в остальных состояниях (поле `speaking` определяет показ подсвечивающейся иконки в трее и подавляется при `muted` или `deafened`). Событие `xeoncraft://check-updates` открывает вкладку «Обновления» в настройках текущего WebView и запускает проверку.

Команда `notify_chat_message({ payload })` принимает строгий `ChatNotificationPayload` (канал, опциональный `message_id`, автор, очищенное превью, категория `message` \| `mention` \| `reply`, флаг приватности, опциональное число изображений, опциональный уменьшенный PNG-аватар до 64×64 / 32 КиБ в base64, `allow_when_focused`, `force`, а также `NotificationPresentation` с режимом доставки `custom` \| `system`, углом экрана, целевым монитором, длительностью, лимитом видимых карточек и снимком `NotificationTheme`). На Windows в режиме `custom` отображается нативное Win32-окно с откатом на `tauri-plugin-notification` при сбое; на macOS/Linux и в режиме `system` сразу используются системные уведомления ОС. Команда `dismiss_notifications` немедленно закрывает все активные кастомные уведомления. Клик по карточке уведомления показывает главное окно и отправляет `xeoncraft://open-notification-channel` в `main` WebView.

Проверка `check_update` возвращает текущую версию, сведения о доступном обновлении и признак `downloaded`. Команды `download_update` и `install_update` принимают `{ version }`. Первая проверяет подпись при загрузке, вторая устанавливает только ранее загруженный пакет указанной версии и перезапускает приложение.

Клиент показывает вкладку «Разработчик» и включает инспектор только для роли `founder` из профиля текущей сессии. `set_devtools({ enabled, token })` пересоздаёт `main`, чтобы закрыть ранее открытый инспектор. Токен передаётся новому WebView один раз в ответе `desktop_bootstrap`, который также возвращает `devtools_enabled`. `open_devtools` открывает инспектор только при включённой настройке. При завершении сессии инспектор сбрасывается, а новый WebView создаётся без токена.

## Генерация TS-контрактов

DTO в `crates/protocol` размечаются `serde` + `ts-rs`:
- Обновить: `cargo run --locked -p protocol --bin export-ts`
- Проверить: `cargo run --locked -p protocol --bin export-ts -- --check`
- Выход: `apps/desktop/ui/src/generated/protocol/index.ts` (коммитится в репозиторий, вручную не редактируется).
