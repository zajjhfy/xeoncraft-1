# Модель данных

## Схема SQLite

SQLite работает на локальном томе (WAL, `FOREIGN KEY`, `busy_timeout`). Все ID — UUID; время — целые мс UTC (в API — RFC 3339). Секреты кодов и сессий хранятся только в виде хешей. Внешние ключи включены на каждом соединении.

| Таблица | Ключевые поля | Инварианты |
|---|---|---|
| `server_metadata` | `server_id`, `channels_seeded_at` | Одна строка установки. `server_id` неизменяем и сохраняется при бэкапе/переносе. |
| `users` | `id`, `nickname`, `display_name`, `status`, `bio`, `role`, `avatar_id`, `avatar_png`, `activity_mode`, `created_at` | `nickname` уникален в нижнем регистре и неизменяем. Пустые `status`/`bio` → `NULL`. `role`: `member` (по умолчанию) \| `admin`. `activity_mode`: `online` \| `invisible` \| `do_not_disturb`. |
| `invite_codes` | `id`, `secret_hash`, `purpose`, `target_user_id`, `max_uses`, `use_count`, `created_at`, `expires_at`, `revoked_at` | `secret_hash` уникален. Для `registration` `target_user_id = NULL`; для `device_login` указывает на `users.id` и `max_uses = 1`. `0 <= use_count <= max_uses`. |
| `sessions` | `id`, `user_id`, `token_hash`, `created_at`, `expires_at`, `revoked_at` | `token_hash` уникален. Активная сессия не отозвана и не истекла. ID сессии отделён от bearer-токена и используется как LiveKit `identity`. Индекс по `user_id`. |
| `channels` | `id`, `slug`, `name`, `kind`, `position`, `last_message_seq` | `slug` уникален. `kind`: `text` \| `voice`. Сортировка: `(position, id)`. У `voice` `last_message_seq = 0`. |
| `messages` | `id`, `channel_id`, `author_id`, `client_message_id`, `seq`, `body`, `created_at`, `edited_at`, `original_body_hash`, `pinned_at`, `pinned_by`, `reply_to_id`, `is_pin_notice`, `original_images_hash`, `revision` | Только `text`-каналы. Уникальны `(channel_id, seq)` и `(channel_id, author_id, client_message_id)`. Первый `seq = 1`. Индекс `(channel_id, seq)`. При наличии вложений `body` может быть пустым. |
| `message_images` | `id`, `message_id`, `position`, `mime_type`, `width`, `height`, `bytes` | Порядок уникален в сообщении. Каскадное удаление с сообщением. |
| `message_reactions` | `message_id`, `emoji`, `user_id` | Составной PK (одна реакция данного эмодзи на аккаунт). Каскадное удаление с сообщением. |
| `deleted_message_attempts` | `channel_id`, `author_id`, `client_message_id` | Блокирует повторную отправку удалённого сообщения. Удаляется с каналом. |
| `message_send_rate` | `channel_id`, `author_id`, `sent_at` | Скользящее окно: 5 новых сообщений за 5000 мс на пару `(channel_id, author_id)`. Сохраняется при удалении сообщения, удаляется с каналом/аккаунтом. |
| `channel_read_states` | `user_id`, `channel_id`, `last_read_seq`, `updated_at` | PK `(user_id, channel_id)`. Только `text`-каналы (триггер). `last_read_seq >= 0` монотонен. Каскадное удаление с каналом/пользователем. |

## Транзакционные правила

- **Регистрация и вход (`BEGIN IMMEDIATE`):** формат проверяется до транзакции. Условное списание инвайта (назначение, срок, отзыв, остаток) → создание пользователя или выбор `target_user_id` → инициализация `channel_read_states` непустых текстовых каналов текущим `last_message_seq` (для новых аккаунтов) → создание сессии. Ошибка (в т. ч. конфликт ника) откатывает транзакцию целиком. Отзыв сессии условен и идемпотентен.
- **Профиль:** изображение (статичный PNG/JPEG/WebP, ≥ 128×128, ≤ 8 МиБ, без анимации) декодируется и нормализуется в PNG 512×512 до транзакции. В пишущей транзакции проверяется сессия и обновляются поля и аватар (при замене генерируется новый `avatar_id`).
- **Каналы (`BEGIN IMMEDIATE`):** требуется активная сессия и роль `admin`. `name` (обрезанное): 1–64 Unicode scalar без управляющих символов. Новый канал получает `slug` вида `text-<uuid>` / `voice-<uuid>`, `position = MAX(position) + 10` (или `+ 1` у `i32::MAX`), `last_message_seq = 0`. `kind` неизменяем. Удаление в одной транзакции удаляет `messages` канала и строку в `channels`; после коммита шлётся `channel.deleted` и best-effort `RoomService.DeleteRoom` для `voice`.
- **Отправка сообщения:** декодирование вложений — вне транзакции. В транзакции проверяются доступ, тип канала и существование `(channel_id, author_id, client_message_id)`. Совпадение `(body, reply_to_id, images_hash)` → идемпотентный возврат текущей версии (`200`); несовпадение или запись в `deleted_message_attempts` → `409`. Для новой записи проверяются цель ответа и квота `message_send_rate` (повторы и `pin_notice` квоту не тратят), инкрементируется `last_message_seq`, сохраняются сообщение/вложения/отметка квоты, монотонно продвигается `last_read_seq` автора.
- **Правки, закрепления, удаление, реакции:** редактирует текст только автор; удаляет автор или `admin` (оставляя `client_message_id` в `deleted_message_attempts` и не уменьшая `last_message_seq`). Закрепить может любой участник — при новом закреплении в той же транзакции добавляется `pin_notice` со своим `seq`, `reply_to_id` на оригинал и продвижением `last_read_seq`. Снять закрепление или удалить `pin_notice` может автор действия/`pinned_by` или `admin`. Удаление `pin_notice` не снимает закрепление оригинала. Ответы на удалённый оригинал получают `status: "deleted"`. Правка, закрепление, открепление и изменение реакций инкрементируют `revision`.
- **Состояние прочтения:** `POST /api/v1/channels/{id}/read` в `BEGIN IMMEDIATE` ограничивает `last_read_seq` сверху `channels.last_message_seq` и обновляет только при росте. `unread_count` и `first_unread_seq` считаются в снимке чтения по `seq > last_read_seq AND author_id != user_id AND is_pin_notice = 0`. После коммита шлётся `read_state.updated` только сессиям этого аккаунта.

## Эфемерное и локальное состояние

- **Axum (память):** счётчики WS и флаги бездействия на каждое соединение, последний `VoiceSnapshot` от LiveKit. Профили сверяются после HTTP-записей и раз в секунду (для изменений роли из CLI).
- **LiveKit (память):** активные комнаты (имя = UUID канала), участники (`identity` = UUID сессии, `metadata` = UUID аккаунта, атрибут `xeoncraft.deafened`), треки.
- **Tauri (OS):** файл профиля `(canonical_origin, server_id)` и флаг `restore_session`; bearer-токен в системном keyring.
- **WebView (память):** сообщения, голосовые JWT, состояние звонка, черновики каналов.
- **WebView (`localStorage`):**
  - `xeoncraft.voice.noiseSuppression` — `off` \| `standard` (default) \| `rnnoise`
  - `xeoncraft.voice.volumes` — общие уровни входа/выхода (0–100)
  - `xeoncraft.voice.devices` — выбранные устройства ввода/вывода
  - `xeoncraft.voice.participant-volumes.<server_id>` — персональная громкость участников
  - `xeoncraft.voice.shortcuts` — пользовательские хоткеи
  - `xeoncraft.sounds.volumes` — общая и индивидуальная громкость звуковых эффектов
  - `xeoncraft.sidebarWidth` — ширина панели каналов (288–432 px)

## Миграции и начальный seed

Опубликованные миграции ([crates/server/migrations](../crates/server/migrations)) неизменяемы и применяются SQLx при старте до готовности сервера:

`0001_identity_and_channels` · `0002_messages` · `0003_account_profiles` · `0004_message_crud` · `0005_message_send_retries` · `0006_message_pin_notices` · `0007_activity_mode` · `0008_message_images_and_reactions` · `0009_channel_read_states` · `0010_message_send_rate`.

До первой готовности пустой БД сервер импортирует TOML-файл из `XEON_CHANNELS_SEED` (в Compose — `deploy/channels.toml`, read-only): поля `slug`, `name`, `kind` (`text` \| `voice`), `position`. Требуется минимум один текстовый канал. Создание строк и установка `channels_seeded_at` происходят в одной транзакции; при повторных стартах каталог читается из SQLite.

Резервная копия включает всю БД, `server_id`, историю миграций и вложения/реакции/отметки прочтения.
