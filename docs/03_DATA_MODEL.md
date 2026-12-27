# Модель данных

## Схема SQLite

SQLite работает на локальном томе (WAL, `FOREIGN KEY`, `busy_timeout`, `PRAGMA synchronous = NORMAL`) с отдельным пишущим пулом (`max 1`) и пулом чтения (`max 16`, `read_only`). Все ID — UUID; время — целые мс UTC (в API — RFC 3339). Секреты кодов и сессий хранятся только в виде хешей. Внешние ключи включены на каждом соединении.

| Таблица | Ключевые поля | Инварианты |
|---|---|---|
| `server_metadata` | `server_id`, `channels_seeded_at` | Одна строка установки. `server_id` неизменяем и сохраняется при бэкапе/переносе. |
| `users` | `id`, `nickname`, `display_name`, `status`, `bio`, `role`, `avatar_id`, `avatar_png`, `activity_mode`, `created_at`, `deleted_at` | `nickname` уникален в нижнем регистре и неизменяем. Пустые `status`/`bio` → `NULL`. `role`: `member` (по умолчанию) \| `admin` \| `founder`. `activity_mode`: `online` \| `invisible` \| `do_not_disturb`. |
| `invite_codes` | `id`, `secret_hash`, `purpose`, `target_user_id`, `created_by`, `max_uses`, `use_count`, `created_at`, `expires_at`, `revoked_at` | `secret_hash` уникален. Для `registration` `target_user_id = NULL`; для `device_login` указывает на `users.id` и `max_uses = 1`. `0 <= use_count <= max_uses`. |
| `sessions` | `id`, `user_id`, `token_hash`, `created_at`, `expires_at`, `revoked_at` | `token_hash` уникален. Активная сессия не отозвана и не истекла. ID сессии отделён от bearer-токена и используется как LiveKit `identity`. Индекс по `user_id`. |
| `channels` | `id`, `slug`, `name`, `kind`, `position`, `last_message_seq` | `slug` уникален. `kind`: `text` \| `voice`. Сортировка: `(position, id)`. У `voice` `last_message_seq = 0`. |
| `messages` | `id`, `channel_id`, `author_id`, `client_message_id`, `seq`, `body`, `created_at`, `edited_at`, `original_body_hash`, `pinned_at`, `pinned_by`, `reply_to_id`, `is_pin_notice`, `original_images_hash`, `revision` | Только `text`-каналы. Уникальны `(channel_id, seq)` и `(channel_id, author_id, client_message_id)`. Первый `seq = 1`. Индексы: `(channel_id, seq)`, частичный `idx_messages_channel_pinned` и покрывающий частичный `idx_messages_unread (channel_id, seq, author_id) WHERE is_pin_notice = 0`. При наличии вложений `body` может быть пустым. |
| `message_images` | `id`, `message_id`, `position`, `mime`, `width`, `height`, `contents` | Порядок уникален в сообщении. Каскадное удаление с сообщением. Новые вложения пишутся как неизменяемые файлы `<db_dir>/media/<id>` (`contents = NULL`); устаревшие встроенные BLOB автоматически переносятся на диск при старте. |
| `message_reactions` | `message_id`, `emoji`, `user_id` | Составной PK (одна реакция данного эмодзи на аккаунт). Каскадное удаление с сообщением. |
| `deleted_message_attempts` | `channel_id`, `author_id`, `client_message_id` | Блокирует повторную отправку удалённого сообщения. Удаляется с каналом. |
| `message_send_rate` | `channel_id`, `author_id`, `sent_at` | Скользящее окно: 5 новых сообщений за 5000 мс на пару `(channel_id, author_id)`. Сохраняется при удалении сообщения, удаляется с каналом/аккаунтом. |
| `channel_read_states` | `user_id`, `channel_id`, `last_read_seq`, `updated_at` | PK `(user_id, channel_id)`. Только `text`-каналы (триггер). `last_read_seq >= 0` монотонен. Каскадное удаление с каналом/пользователем. |

## Транзакционные правила

- **Управление** проверяет сессию, роль и цель в той же транзакции, что и изменение (`BEGIN IMMEDIATE`). Удаление аккаунта отзывает сессии и коды (выданные пользователем и для него), очищает текст профиля и аватар, освобождает ник, оставляет обезличенную строку с `deleted_at` для внешних ключей истории. Публичный и административный каталоги её исключают. Триггеры блокируют новые коды входа для удалённого аккаунта и удаление или понижение последнего основателя. Ручное создание и регистрация одинаково инициализируют отметки прочтения. Связь кода с выдавшим его аккаунтом хранится в `created_by` (NULL для CLI и прежних записей).
- **Регистрация и вход (`BEGIN IMMEDIATE`):** формат и наличие активного кода проверяются на пуле чтения до декодирования аватара (под общим семафором декодирования изображений) и до транзакции. В `BEGIN IMMEDIATE` условное списание инвайта (назначение, срок, отзыв, остаток) → создание пользователя или выбор `target_user_id` → инициализация `channel_read_states` непустых текстовых каналов текущим `last_message_seq` (для новых аккаунтов) → создание сессии. Ошибка (в т. ч. конфликт ника) откатывает транзакцию целиком. Отзыв сессии условен и идемпотентен.
- **Профиль:** изображение (статичный PNG/JPEG/WebP, ≥ 128×128, ≤ 8192 px по стороне, ≤ 24×1024² px, ≤ 8 МиБ, буфер ≤ 128 МиБ, без анимации) декодируется под общим семафором и нормализуется в PNG 512×512 до транзакции. В пишущей транзакции проверяется сессия и обновляются поля и аватар (при замене генерируется новый `avatar_id`).
- **Каналы (`BEGIN IMMEDIATE`):** требуется активная сессия и роль `admin` или `founder`. `name` (обрезанное): 1–64 Unicode scalar без управляющих символов. Новый канал получает `slug` вида `text-<uuid>` / `voice-<uuid>`, `position = MAX(position) + 10` (или `+ 1` у `i32::MAX`), `last_message_seq = 0`. `kind` неизменяем. Удаление в одной транзакции удаляет `messages` канала и строку в `channels`; после коммита удаляются файлы вложений канала из `media/`, шлётся `channel.deleted` и best-effort `RoomService.DeleteRoom` для `voice`.
- **Отправка сообщения:** до декодирования вложений (ограниченного общим семафором) на пуле чтения проверяются сессия, тип канала, tombstone/ответ и квота `message_send_rate` для новых отправок; проверенные файлы вложений атомарно записываются в `media/<id>` до `BEGIN IMMEDIATE` (и удаляются при откате/повторе). В транзакции повторно и атомарно проверяются доступ, тип канала и существование `(channel_id, author_id, client_message_id)`. Совпадение `(body, reply_to_id, images_hash)` → идемпотентный возврат текущей версии (`200`); несовпадение или запись в `deleted_message_attempts` → `409`. Для новой записи проверяются цель ответа и квота `message_send_rate` (повторы и `pin_notice` квоту не тратят), инкрементируется `last_message_seq`, сохраняются сообщение/метаданные вложений/отметка квоты, монотонно продвигается `last_read_seq` автора.
- **Правки, закрепления, удаление, реакции:** редактирует текст только автор; удаляет автор или модератор (`founder`, `admin`), оставляя `client_message_id` в `deleted_message_attempts`, не уменьшая `last_message_seq` и удаляя файлы вложений из `media/` после коммита. Закрепить может любой участник (до `50` закреплённых сообщений в канале) — при новом закреплении в той же транзакции добавляется `pin_notice` со своим `seq`, `reply_to_id` на оригинал и продвижением `last_read_seq`. Снять закрепление или удалить `pin_notice` может автор действия/`pinned_by` или модератор. Удаление `pin_notice` не снимает закрепление оригинала. Ответы на удалённый оригинал получают `status: "deleted"`. Правка, закрепление, открепление и изменение реакций инкрементируют `revision`.
- **Состояние прочтения:** `POST /api/v1/channels/{id}/read` предварительно проверяет на пуле чтения, продвигается ли `last_read_seq`, и при no-op не берёт пишущую блокировку. При продвижении в `BEGIN IMMEDIATE` ограничивает `last_read_seq` сверху `channels.last_message_seq` и обновляет монотонно. `unread_count` и `first_unread_seq` считаются за один проход `LEFT JOIN ... GROUP BY` по покрывающему индексу `idx_messages_unread` (`seq > last_read_seq AND author_id != user_id AND is_pin_notice = 0`). После коммита шлётся `read_state.updated` только сессиям этого аккаунта.

## Эфемерное и локальное состояние

- **Axum (память):** счётчики WS и флаги бездействия на каждое соединение, последний `VoiceSnapshot` от LiveKit. Профили сверяются после HTTP-записей и раз в секунду (для изменений роли из CLI).
- **LiveKit (память):** активные комнаты (имя = UUID канала), участники (`identity` = UUID сессии, `metadata` = UUID аккаунта, атрибут `xeoncraft.deafened`), треки.
- **Tauri (OS):** файл профиля `(canonical_origin, server_id)` и флаг `restore_session`; bearer-токен в системном keyring. Локальная настройка закрытия в трей хранится отдельно в `close-to-tray.json` в каталоге конфигурации приложения и применяется до запуска WebView. Выбранная иконка приложения (одна из 8 заготовленных или режим «Свои цвета» `{ mode: "custom", bg, fg }`; не зависит от темы) хранится в `app-icon.json` с обратной совместимостью для ранее сохранённого строкового ID. Папка последнего сохранённого изображения хранится в `image-download-directory.json`.
  - `screen-share-preferences.json` — пресет качества и переключатель «Передавать звук» последней подтверждённой демонстрации Windows. При отсутствии сохранённого выбора панель открывается с `1080p · 30 fps` и выключенным звуком.
- **WebView (память):** сообщения, ограниченный LRU-кеш `blob:`-URL изображений чата (до 32 файлов / 64 МиБ, очищается при выходе/смене сессии), голосовые JWT, состояние звонка, черновики каналов.
- **WebView (`localStorage`):**
  - `xeoncraft.voice.noiseSuppression` — `off` \| `standard` (default) \| `rnnoise`
  - `xeoncraft.voice.volumes` — общие уровни входа/выхода (0–100)
  - `xeoncraft.voice.devices` — выбранные устройства ввода/вывода
  - `xeoncraft.voice.participant-volumes.<server_id>` — персональная громкость участников
  - `xeoncraft.voice.shortcuts` — пользовательские хоткеи
  - `xeoncraft.sounds.volumes` — общая и индивидуальная громкость звуковых эффектов
  - `xeoncraft.sidebarWidth` — ширина панели каналов (288–432 px)
  - `lastNotifiedVersion` — последняя версия, для которой показано уведомление
  - `xeoncraft.lastSeenVersion` — версия клиента, до которой включительно просмотрены или пропущены заметки «Что нового». Общая для установки, независимо от аккаунта. При закрытии окна версия сохраняется в памяти WebView и по возможности в `localStorage`. При откате сохраняется старшая версия. Если значение повреждено или новых записей нет, текущая версия записывается без показа окна.
  - `xeoncraft.appearance` — конфигурация внешнего вида (версия схемы `1`: тема, палитра, типографика, стиль сообщений, фон, анимации, шрифт и скругление логотипа)
  - `xeoncraft.appearance.presets` — пользовательские именованные пресеты оформления (до 50 штук)
  - `xeoncraft.theme` — устаревший ключ (`"contrast"` \| `"forest"`), автоматически мигрируется в `xeoncraft.appearance` при первом запуске
  - При отсутствии `xeoncraft.lastSeenVersion` клиент до запуска уведомлений проверяет наличие `lastNotifiedVersion`, `xeoncraft.appearance`, `xeoncraft.sidebarWidth`, `xeoncraft.sounds.volumes`, `xeoncraft.voice.*` или `xeoncraft.theme`. При наличии любого из этих ключей после входа показываются заметки только установленной версии. На чистой установке первый вход молча фиксирует версию.
- **WebView (`IndexedDB`):**
  - `xeoncraft-appearance` (хранилище `wallpapers`):
    - ключ `active` — бинарный файл пользовательского фонового изображения (`PNG`/`JPEG`/`WebP`, до 10 МиБ), отображаемый через `blob:`-URL с освобождением предыдущего URL при замене или удалении; не включается в экспорт JSON и строковый код темы.
    - ключ `logo` — бинарный файл пользовательского логотипа сервера (`PNG`/`JPEG`/`WebP`, до 5 МиБ), отображаемый через `blob:`-URL с освобождением предыдущего URL при замене или удалении; не включается в экспорт JSON и строковый код темы.

## Миграции и начальный seed

Опубликованные миграции ([crates/server/migrations](../crates/server/migrations)) неизменяемы и применяются SQLx при старте до готовности сервера:

`0001_identity_and_channels` · `0002_messages` · `0003_account_profiles` · `0004_message_crud` · `0005_message_send_retries` · `0006_message_pin_notices` · `0007_activity_mode` · `0008_message_images_and_reactions` · `0009_channel_read_states` · `0010_message_send_rate` · `0011_messages_unread_index` · `0012_external_message_images` · `0013_founder_and_access`.

Миграция 0013 заменяет ограничение роли через промежуточный столбец, сохраняя UUID, историю и сессии. Один раз при обновлении SQLx назначает роли по нормализованному уникальному нику (`zajjhfy` → `founder`, `mcdead` → `admin`). Отсутствующие аккаунты пропускаются. Сидирование создаёт только каналы. Последующая регистрация с этими никами прав не даёт.

До первой готовности пустой БД сервер импортирует TOML-файл из `XEON_CHANNELS_SEED` (в Compose — `deploy/channels.toml`, read-only): поля `slug`, `name`, `kind` (`text` \| `voice`), `position`. Требуется минимум один текстовый канал. Создание строк и установка `channels_seeded_at` происходят в одной транзакции; при повторных стартах каталог читается из SQLite.

Резервная копия включает снимок SQLite (`server_id`, историю миграций, каналы, сообщения, реакции, отметки прочтения) и каталог неизменяемых файлов вложений `media/` (в регулярных бэкапах хранится одно инкрементальное зеркало `backups/media/`).
