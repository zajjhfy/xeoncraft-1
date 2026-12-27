use crate::{
    auth,
    message_images::{self, PendingImages},
    now_ms, read_states, utc_iso,
};
use anyhow::Context;
use protocol::{
    channels::ChannelReadState,
    messages::{
        MAX_CHANNEL_PINS, MAX_MESSAGE_BODY_BYTES, MAX_MESSAGE_REACTIONS, Message, MessageKind,
        MessagePage, MessagePageQuery, MessageReply, SendMessageRequest, SetMessageReactionRequest,
        UpdateMessageRequest,
    },
};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, QueryBuilder, Sqlite, SqliteConnection, SqlitePool};
use std::path::Path;
use uuid::Uuid;

const SEND_WINDOW_MS: i64 = 5_000;
const SEND_LIMIT: i64 = 5;

const SELECT_MESSAGES: &str =
    "SELECT m.id, m.author_id, u.display_name, u.avatar_id, m.client_message_id, m.seq, m.body,
            m.created_at, m.is_pin_notice, m.edited_at, m.original_body_hash, m.pinned_at, m.pinned_by,
            pu.display_name AS pinned_by_display_name, pu.avatar_id AS pinned_by_avatar_id,
            m.reply_to_id, r.author_id AS reply_author_id,
            ru.display_name AS reply_author_display_name, ru.avatar_id AS reply_author_avatar_id,
            r.body AS reply_body, m.original_images_hash, m.revision,
            (SELECT json_group_array(json_object('id', id, 'width', width, 'height', height) ORDER BY position)
             FROM message_images WHERE message_id = m.id) AS images,
            (SELECT json_group_array(json_object('emoji', emoji, 'user_ids', json(user_ids)) ORDER BY emoji)
             FROM (SELECT emoji, json_group_array(user_id ORDER BY user_id) AS user_ids
                   FROM message_reactions WHERE message_id = m.id GROUP BY emoji)) AS reactions
     FROM messages AS m
     JOIN users AS u ON u.id = m.author_id
     LEFT JOIN users AS pu ON pu.id = m.pinned_by
     LEFT JOIN messages AS r ON r.id = m.reply_to_id AND r.channel_id = m.channel_id
     LEFT JOIN users AS ru ON ru.id = r.author_id
     WHERE m.channel_id = ";

#[derive(Debug, thiserror::Error)]
pub enum MessageError {
    #[error("invalid request")]
    InvalidRequest,
    #[error("invalid session")]
    InvalidSession,
    #[error("channel not found")]
    ChannelNotFound,
    #[error("channel is not a text channel")]
    ChannelNotText,
    #[error("message not found")]
    MessageNotFound,
    #[error("message action forbidden")]
    Forbidden,
    #[error("client message ID conflicts with a previous send")]
    Conflict,
    #[error("message send is limited for {0} seconds")]
    RateLimited(u32),
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

impl From<sqlx::Error> for MessageError {
    fn from(error: sqlx::Error) -> Self {
        Self::Internal(error.into())
    }
}

#[derive(FromRow)]
struct MessageRow {
    id: String,
    author_id: String,
    display_name: String,
    avatar_id: Option<String>,
    client_message_id: String,
    seq: i64,
    body: String,
    created_at: i64,
    is_pin_notice: bool,
    edited_at: Option<i64>,
    original_body_hash: Option<Vec<u8>>,
    pinned_at: Option<i64>,
    pinned_by: Option<String>,
    pinned_by_display_name: Option<String>,
    pinned_by_avatar_id: Option<String>,
    reply_to_id: Option<String>,
    reply_author_id: Option<String>,
    reply_author_display_name: Option<String>,
    reply_author_avatar_id: Option<String>,
    reply_body: Option<String>,
    original_images_hash: Option<Vec<u8>>,
    revision: i64,
    images: String,
    reactions: String,
}

impl MessageRow {
    fn into_message(self, channel_id: Uuid) -> anyhow::Result<Message> {
        let pinned_by = match (self.pinned_by, self.pinned_by_display_name) {
            (Some(id), Some(name)) => Some(auth::to_user(id, name, self.pinned_by_avatar_id)?),
            (None, None) => None,
            _ => anyhow::bail!("inconsistent pinned_by user join in database"),
        };
        let reply_to = match self.reply_to_id {
            None => None,
            Some(reply_id) => {
                let id = Uuid::parse_str(&reply_id)?;
                match (
                    self.reply_author_id,
                    self.reply_author_display_name,
                    self.reply_body,
                ) {
                    (Some(author_id), Some(display_name), Some(body)) => {
                        Some(MessageReply::Available {
                            id,
                            author: auth::to_user(
                                author_id,
                                display_name,
                                self.reply_author_avatar_id,
                            )?,
                            body,
                        })
                    }
                    _ => Some(MessageReply::Deleted { id }),
                }
            }
        };
        Ok(Message {
            id: Uuid::parse_str(&self.id)?,
            channel_id,
            author: auth::to_user(self.author_id, self.display_name, self.avatar_id)?,
            client_message_id: Uuid::parse_str(&self.client_message_id)?,
            seq: self.seq.to_string(),
            body: self.body,
            created_at: utc_iso(self.created_at)?,
            kind: self.is_pin_notice.then_some(MessageKind::PinNotice),
            edited_at: self.edited_at.map(utc_iso).transpose()?,
            pinned_at: self.pinned_at.map(utc_iso).transpose()?,
            pinned_by,
            reply_to,
            revision: (self.revision > 0).then(|| self.revision.to_string()),
            images: nonempty_json_array(&self.images)?,
            reactions: nonempty_json_array(&self.reactions)?,
        })
    }
}

fn nonempty_json_array<T: serde::de::DeserializeOwned>(
    json: &str,
) -> Result<Option<Vec<T>>, serde_json::Error> {
    if json == "[]" {
        return Ok(None);
    }
    serde_json::from_str(json).map(Some)
}

enum PageDirection {
    Earlier(Option<i64>),
    After { cursor: i64, until: Option<i64> },
}

struct PageWindow {
    direction: PageDirection,
    limit: usize,
}

impl PageWindow {
    fn parse(query: MessagePageQuery) -> Result<Self, MessageError> {
        let limit = query.limit.unwrap_or(50);
        if !(1..=100).contains(&limit) {
            return Err(MessageError::InvalidRequest);
        }
        let direction = match (query.before, query.after, query.until) {
            (before, None, None) => {
                PageDirection::Earlier(before.as_deref().map(parse_cursor).transpose()?)
            }
            (None, Some(after), until) => PageDirection::After {
                cursor: parse_cursor(&after)?,
                until: until.as_deref().map(parse_cursor).transpose()?,
            },
            _ => return Err(MessageError::InvalidRequest),
        };
        Ok(Self {
            direction,
            limit: usize::from(limit),
        })
    }
}

fn parse_cursor(value: &str) -> Result<i64, MessageError> {
    if value.is_empty()
        || (value.len() > 1 && value.starts_with('0'))
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(MessageError::InvalidRequest);
    }
    value.parse().map_err(|_| MessageError::InvalidRequest)
}

fn validate_body(body: &str, has_images: bool) -> Result<(), MessageError> {
    if body.len() > MAX_MESSAGE_BODY_BYTES || (!has_images && body.trim().is_empty()) {
        return Err(MessageError::InvalidRequest);
    }
    Ok(())
}

async fn require_text_channel(
    connection: &mut SqliteConnection,
    channel_id: Uuid,
) -> Result<i64, MessageError> {
    let (kind, head): (String, i64) =
        sqlx::query_as("SELECT kind, last_message_seq FROM channels WHERE id = ?")
            .bind(channel_id.to_string())
            .fetch_optional(connection)
            .await?
            .ok_or(MessageError::ChannelNotFound)?;
    if kind != "text" {
        return Err(MessageError::ChannelNotText);
    }
    Ok(head)
}

async fn fetch_message(
    connection: &mut SqliteConnection,
    channel_id: Uuid,
    message_id: Uuid,
) -> Result<Option<MessageRow>, sqlx::Error> {
    let mut query = QueryBuilder::<Sqlite>::new(SELECT_MESSAGES);
    query
        .push_bind(channel_id.to_string())
        .push(" AND m.id = ")
        .push_bind(message_id.to_string());
    query
        .build_query_as::<MessageRow>()
        .fetch_optional(connection)
        .await
}

pub async fn page(
    pool: &SqlitePool,
    token: &str,
    channel_id: Uuid,
    query: MessagePageQuery,
) -> Result<MessagePage, MessageError> {
    let window = PageWindow::parse(query)?;
    let mut transaction = pool.begin().await?;
    auth::session_user(&mut *transaction, token)
        .await?
        .ok_or(MessageError::InvalidSession)?;
    let head = require_text_channel(&mut transaction, channel_id).await?;
    let history_version: String = sqlx::query_scalar(
        "SELECT c.history_version || ':' || s.message_profile_version
         FROM channels c CROSS JOIN server_metadata s WHERE c.id = ?",
    )
    .bind(channel_id.to_string())
    .fetch_one(&mut *transaction)
    .await?;

    let mut query = QueryBuilder::<Sqlite>::new(SELECT_MESSAGES);
    query.push_bind(channel_id.to_string());
    let (snapshot, earlier) = match window.direction {
        PageDirection::Earlier(before) => {
            let upper = before.map_or(head, |value| head.min(value - 1));
            query.push(" AND m.seq <= ").push_bind(upper);
            query.push(" ORDER BY m.seq DESC");
            (head, true)
        }
        PageDirection::After { cursor, until } => {
            let upper = until.map_or(head, |value| head.min(value));
            query.push(" AND m.seq > ").push_bind(cursor);
            query.push(" AND m.seq <= ").push_bind(upper);
            query.push(" ORDER BY m.seq ASC");
            (upper, false)
        }
    };
    query.push(" LIMIT ").push_bind(window.limit as i64 + 1);
    let mut rows = query
        .build_query_as::<MessageRow>()
        .fetch_all(&mut *transaction)
        .await?;
    transaction.commit().await?;

    let has_more = rows.len() > window.limit;
    rows.truncate(window.limit);
    let next = if has_more {
        rows.last().map(|row| row.seq.to_string())
    } else {
        None
    };
    let (next_before, next_after) = if earlier {
        rows.reverse();
        (next, None)
    } else {
        (None, next)
    };
    Ok(MessagePage {
        messages: rows
            .into_iter()
            .map(|row| row.into_message(channel_id))
            .collect::<Result<_, _>>()?,
        snapshot_seq: snapshot.to_string(),
        next_before,
        next_after,
        history_version: Some(history_version),
    })
}

pub async fn pins(
    pool: &SqlitePool,
    token: &str,
    channel_id: Uuid,
) -> Result<Vec<Message>, MessageError> {
    let mut transaction = pool.begin().await?;
    auth::session_user(&mut *transaction, token)
        .await?
        .ok_or(MessageError::InvalidSession)?;
    require_text_channel(&mut transaction, channel_id).await?;

    let mut query = QueryBuilder::<Sqlite>::new(SELECT_MESSAGES);
    query
        .push_bind(channel_id.to_string())
        .push(" AND m.pinned_at IS NOT NULL ORDER BY m.pinned_at DESC, m.seq DESC LIMIT ")
        .push_bind(MAX_CHANNEL_PINS as i64);
    let rows = query
        .build_query_as::<MessageRow>()
        .fetch_all(&mut *transaction)
        .await?;
    transaction.commit().await?;
    rows.into_iter()
        .map(|row| row.into_message(channel_id))
        .collect::<Result<_, _>>()
        .map_err(MessageError::Internal)
}

pub enum SendOutcome {
    Created {
        message: Message,
        read_state: Option<ChannelReadState>,
    },
    Existing(Message),
}

pub enum UpdateOutcome {
    Updated(Message),
    Unchanged(Message),
}

pub struct PinOutcome {
    pub message: Message,
    pub notice: Option<Message>,
    pub read_state: Option<ChannelReadState>,
}

async fn append_message(
    connection: &mut SqliteConnection,
    channel_id: Uuid,
    head: i64,
    author_id: Uuid,
    request: SendMessageRequest,
    is_pin_notice: bool,
    images: PendingImages,
) -> Result<Message, MessageError> {
    let seq = head.checked_add(1).context("channel sequence exhausted")?;
    let id = Uuid::new_v4();
    sqlx::query("UPDATE channels SET last_message_seq = ? WHERE id = ?")
        .bind(seq)
        .bind(channel_id.to_string())
        .execute(&mut *connection)
        .await?;
    sqlx::query(
        "INSERT INTO messages (id, channel_id, author_id, client_message_id, seq, body, created_at,
                               reply_to_id, is_pin_notice, original_images_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(id.to_string())
    .bind(channel_id.to_string())
    .bind(author_id.to_string())
    .bind(request.client_message_id.to_string())
    .bind(seq)
    .bind(&request.body)
    .bind(now_ms())
    .bind(request.reply_to_id.map(|reply_id| reply_id.to_string()))
    .bind(is_pin_notice)
    .bind(images.hash.as_deref())
    .execute(&mut *connection)
    .await?;
    images.save(connection, id).await?;
    Ok(fetch_message(connection, channel_id, id)
        .await?
        .context("new message missing")?
        .into_message(channel_id)?)
}

pub async fn send(
    read_pool: &SqlitePool,
    write_pool: &SqlitePool,
    media_dir: &Path,
    token: &str,
    channel_id: Uuid,
    mut request: SendMessageRequest,
) -> Result<SendOutcome, MessageError> {
    let uploads = request.images.take().unwrap_or_default();
    validate_body(&request.body, !uploads.is_empty())?;
    PendingImages::precheck(&uploads)?;
    if !uploads.is_empty() {
        // Verify session, text channel, tombstones, reply target, and rate limit before full pixel decoding.
        let mut reader = read_pool.acquire().await?;
        let author = auth::session_user(&mut *reader, token)
            .await?
            .ok_or(MessageError::InvalidSession)?;
        require_text_channel(&mut reader, channel_id).await?;
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM messages
                WHERE channel_id = ? AND author_id = ? AND client_message_id = ?
            )",
        )
        .bind(channel_id.to_string())
        .bind(author.id.to_string())
        .bind(request.client_message_id.to_string())
        .fetch_one(&mut *reader)
        .await?;
        if !exists {
            let deleted: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM deleted_message_attempts
                 WHERE channel_id = ? AND author_id = ? AND client_message_id = ?)",
            )
            .bind(channel_id.to_string())
            .bind(author.id.to_string())
            .bind(request.client_message_id.to_string())
            .fetch_one(&mut *reader)
            .await?;
            if deleted {
                return Err(MessageError::Conflict);
            }
            if let Some(target_id) = request.reply_to_id {
                let is_pin_notice: bool = sqlx::query_scalar(
                    "SELECT is_pin_notice FROM messages WHERE id = ? AND channel_id = ?",
                )
                .bind(target_id.to_string())
                .bind(channel_id.to_string())
                .fetch_optional(&mut *reader)
                .await?
                .ok_or(MessageError::MessageNotFound)?;
                if is_pin_notice {
                    return Err(MessageError::Forbidden);
                }
            }
            let now = now_ms();
            let (count, oldest): (i64, Option<i64>) = sqlx::query_as(
                "SELECT COUNT(*), MIN(sent_at) FROM message_send_rate
                 WHERE channel_id = ? AND author_id = ? AND sent_at > ?",
            )
            .bind(channel_id.to_string())
            .bind(author.id.to_string())
            .bind(now - SEND_WINDOW_MS)
            .fetch_one(&mut *reader)
            .await?;
            if let Some(oldest) = oldest.filter(|_| count >= SEND_LIMIT) {
                let remaining_ms = (oldest + SEND_WINDOW_MS - now).max(1);
                let seconds = u32::try_from((remaining_ms + 999) / 1000).unwrap_or(u32::MAX);
                return Err(MessageError::RateLimited(seconds));
            }
        }
    }
    let images = PendingImages::decode(uploads).await?;
    let staged = images.stage(media_dir).await?;
    let mut transaction = write_pool.begin_with("BEGIN IMMEDIATE").await?;
    let author = auth::session_user(&mut *transaction, token)
        .await?
        .ok_or(MessageError::InvalidSession)?;
    let head = require_text_channel(&mut transaction, channel_id).await?;

    let mut query = QueryBuilder::<Sqlite>::new(SELECT_MESSAGES);
    query
        .push_bind(channel_id.to_string())
        .push(" AND m.author_id = ")
        .push_bind(author.id.to_string())
        .push(" AND m.client_message_id = ")
        .push_bind(request.client_message_id.to_string());
    let existing = query
        .build_query_as::<MessageRow>()
        .fetch_optional(&mut *transaction)
        .await?;
    if let Some(row) = existing {
        let existing_reply = row
            .reply_to_id
            .as_deref()
            .map(Uuid::parse_str)
            .transpose()
            .map_err(anyhow::Error::from)?;
        let body_matches = match &row.original_body_hash {
            Some(hash) => hash[..] == Sha256::digest(request.body.as_bytes())[..],
            None => row.body == request.body,
        };
        if row.is_pin_notice
            || !body_matches
            || existing_reply != request.reply_to_id
            || row.original_images_hash != images.hash
        {
            return Err(MessageError::Conflict);
        }
        transaction.commit().await?;
        return Ok(SendOutcome::Existing(row.into_message(channel_id)?));
    }

    let deleted: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM deleted_message_attempts
         WHERE channel_id = ? AND author_id = ? AND client_message_id = ?)",
    )
    .bind(channel_id.to_string())
    .bind(author.id.to_string())
    .bind(request.client_message_id.to_string())
    .fetch_one(&mut *transaction)
    .await?;
    if deleted {
        return Err(MessageError::Conflict);
    }

    if let Some(target_id) = request.reply_to_id {
        let is_pin_notice: bool = sqlx::query_scalar(
            "SELECT is_pin_notice FROM messages WHERE id = ? AND channel_id = ?",
        )
        .bind(target_id.to_string())
        .bind(channel_id.to_string())
        .fetch_optional(&mut *transaction)
        .await?
        .ok_or(MessageError::MessageNotFound)?;
        if is_pin_notice {
            return Err(MessageError::Forbidden);
        }
    }
    let now = now_ms();
    sqlx::query("DELETE FROM message_send_rate WHERE sent_at <= ?")
        .bind(now - SEND_WINDOW_MS)
        .execute(&mut *transaction)
        .await?;
    let (count, oldest): (i64, Option<i64>) = sqlx::query_as(
        "SELECT COUNT(*), MIN(sent_at) FROM message_send_rate WHERE channel_id = ? AND author_id = ?",
    )
    .bind(channel_id.to_string())
    .bind(author.id.to_string())
    .fetch_one(&mut *transaction)
    .await?;
    if let Some(oldest) = oldest.filter(|_| count >= SEND_LIMIT) {
        let remaining_ms = oldest + SEND_WINDOW_MS - now;
        let seconds = u32::try_from((remaining_ms + 999) / 1000).unwrap_or(u32::MAX);
        return Err(MessageError::RateLimited(seconds));
    }
    let message = append_message(
        &mut transaction,
        channel_id,
        head,
        author.id,
        request,
        false,
        images,
    )
    .await?;
    let seq = head.checked_add(1).context("channel sequence exhausted")?;
    let (read_state, changed) =
        read_states::advance_in_tx(&mut transaction, author.id, channel_id, seq, now_ms()).await?;
    sqlx::query("INSERT INTO message_send_rate (channel_id, author_id, sent_at) VALUES (?, ?, ?)")
        .bind(channel_id.to_string())
        .bind(author.id.to_string())
        .bind(now_ms())
        .execute(&mut *transaction)
        .await?;
    transaction.commit().await?;
    staged.commit();
    Ok(SendOutcome::Created {
        message,
        read_state: changed.then_some(read_state),
    })
}

pub async fn update(
    pool: &SqlitePool,
    token: &str,
    channel_id: Uuid,
    message_id: Uuid,
    request: UpdateMessageRequest,
) -> Result<UpdateOutcome, MessageError> {
    let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
    let user = auth::session_user(&mut *transaction, token)
        .await?
        .ok_or(MessageError::InvalidSession)?;
    require_text_channel(&mut transaction, channel_id).await?;
    let row = fetch_message(&mut transaction, channel_id, message_id)
        .await?
        .ok_or(MessageError::MessageNotFound)?;
    if row.is_pin_notice || row.author_id != user.id.to_string() {
        return Err(MessageError::Forbidden);
    }
    validate_body(&request.body, row.original_images_hash.is_some())?;
    if row.body == request.body {
        transaction.commit().await?;
        return Ok(UpdateOutcome::Unchanged(row.into_message(channel_id)?));
    }
    let edited_at = now_ms();
    sqlx::query(
        "UPDATE messages SET body = ?, edited_at = ?, original_body_hash = COALESCE(original_body_hash, ?),
                             revision = revision + 1
         WHERE id = ? AND channel_id = ?",
    )
        .bind(&request.body)
        .bind(edited_at)
        .bind(&Sha256::digest(row.body.as_bytes())[..])
        .bind(message_id.to_string())
        .bind(channel_id.to_string())
        .execute(&mut *transaction)
        .await?;
    let updated = fetch_message(&mut transaction, channel_id, message_id)
        .await?
        .ok_or(MessageError::MessageNotFound)?
        .into_message(channel_id)?;
    transaction.commit().await?;
    Ok(UpdateOutcome::Updated(updated))
}

pub async fn delete(
    pool: &SqlitePool,
    media_dir: &Path,
    token: &str,
    channel_id: Uuid,
    message_id: Uuid,
) -> Result<(), MessageError> {
    let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
    let (user, role) = auth::session_identity(&mut *transaction, token)
        .await?
        .ok_or(MessageError::InvalidSession)?;
    require_text_channel(&mut transaction, channel_id).await?;
    let author_id: String =
        sqlx::query_scalar("SELECT author_id FROM messages WHERE id = ? AND channel_id = ?")
            .bind(message_id.to_string())
            .bind(channel_id.to_string())
            .fetch_optional(&mut *transaction)
            .await?
            .ok_or(MessageError::MessageNotFound)?;
    if author_id != user.id.to_string() && !role.is_admin() {
        return Err(MessageError::Forbidden);
    }
    let image_ids: Vec<String> =
        sqlx::query_scalar("SELECT id FROM message_images WHERE message_id = ?")
            .bind(message_id.to_string())
            .fetch_all(&mut *transaction)
            .await?;
    sqlx::query(
        "INSERT INTO deleted_message_attempts (channel_id, author_id, client_message_id)
         SELECT channel_id, author_id, client_message_id FROM messages WHERE id = ? AND channel_id = ?",
    )
    .bind(message_id.to_string())
    .bind(channel_id.to_string())
    .execute(&mut *transaction)
    .await?;
    sqlx::query("DELETE FROM messages WHERE id = ? AND channel_id = ?")
        .bind(message_id.to_string())
        .bind(channel_id.to_string())
        .execute(&mut *transaction)
        .await?;
    transaction.commit().await?;
    message_images::remove_files(media_dir, &image_ids).await;
    Ok(())
}

pub async fn pin(
    pool: &SqlitePool,
    token: &str,
    channel_id: Uuid,
    message_id: Uuid,
) -> Result<PinOutcome, MessageError> {
    let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
    let user = auth::session_user(&mut *transaction, token)
        .await?
        .ok_or(MessageError::InvalidSession)?;
    let head = require_text_channel(&mut transaction, channel_id).await?;
    let row = fetch_message(&mut transaction, channel_id, message_id)
        .await?
        .ok_or(MessageError::MessageNotFound)?;
    if row.is_pin_notice {
        return Err(MessageError::Forbidden);
    }
    if row.pinned_at.is_some() {
        transaction.commit().await?;
        return Ok(PinOutcome {
            message: row.into_message(channel_id)?,
            notice: None,
            read_state: None,
        });
    }
    let pinned_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM messages WHERE channel_id = ? AND pinned_at IS NOT NULL",
    )
    .bind(channel_id.to_string())
    .fetch_one(&mut *transaction)
    .await?;
    if pinned_count >= MAX_CHANNEL_PINS as i64 {
        return Err(MessageError::InvalidRequest);
    }
    let pinned_at = now_ms();
    sqlx::query("UPDATE messages SET pinned_at = ?, pinned_by = ?, revision = revision + 1 WHERE id = ? AND channel_id = ?")
        .bind(pinned_at)
        .bind(user.id.to_string())
        .bind(message_id.to_string())
        .bind(channel_id.to_string())
        .execute(&mut *transaction)
        .await?;
    let updated = fetch_message(&mut transaction, channel_id, message_id)
        .await?
        .ok_or(MessageError::MessageNotFound)?
        .into_message(channel_id)?;
    let notice = append_message(
        &mut transaction,
        channel_id,
        head,
        user.id,
        SendMessageRequest {
            client_message_id: Uuid::new_v4(),
            body: format!("{} закрепляет сообщение", user.display_name),
            reply_to_id: Some(message_id),
            images: None,
        },
        true,
        PendingImages::default(),
    )
    .await?;
    let seq = head.checked_add(1).context("channel sequence exhausted")?;
    let (read_state, changed) =
        read_states::advance_in_tx(&mut transaction, user.id, channel_id, seq, now_ms()).await?;
    transaction.commit().await?;
    Ok(PinOutcome {
        message: updated,
        notice: Some(notice),
        read_state: changed.then_some(read_state),
    })
}

pub async fn unpin(
    pool: &SqlitePool,
    token: &str,
    channel_id: Uuid,
    message_id: Uuid,
) -> Result<UpdateOutcome, MessageError> {
    let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
    let (user, role) = auth::session_identity(&mut *transaction, token)
        .await?
        .ok_or(MessageError::InvalidSession)?;
    require_text_channel(&mut transaction, channel_id).await?;
    let row = fetch_message(&mut transaction, channel_id, message_id)
        .await?
        .ok_or(MessageError::MessageNotFound)?;
    if row.is_pin_notice {
        return Err(MessageError::Forbidden);
    }
    let Some(pinned_by) = &row.pinned_by else {
        transaction.commit().await?;
        return Ok(UpdateOutcome::Unchanged(row.into_message(channel_id)?));
    };
    if !role.is_admin() && pinned_by != &user.id.to_string() {
        return Err(MessageError::Forbidden);
    }
    sqlx::query(
        "UPDATE messages SET pinned_at = NULL, pinned_by = NULL, revision = revision + 1
         WHERE id = ? AND channel_id = ?",
    )
    .bind(message_id.to_string())
    .bind(channel_id.to_string())
    .execute(&mut *transaction)
    .await?;
    let updated = fetch_message(&mut transaction, channel_id, message_id)
        .await?
        .ok_or(MessageError::MessageNotFound)?
        .into_message(channel_id)?;
    transaction.commit().await?;
    Ok(UpdateOutcome::Updated(updated))
}

pub async fn set_reaction(
    pool: &SqlitePool,
    token: &str,
    channel_id: Uuid,
    message_id: Uuid,
    request: SetMessageReactionRequest,
) -> Result<UpdateOutcome, MessageError> {
    let emoji = emojis::get(&request.emoji)
        .ok_or(MessageError::InvalidRequest)?
        .as_str();
    let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
    let user = auth::session_user(&mut *transaction, token)
        .await?
        .ok_or(MessageError::InvalidSession)?;
    require_text_channel(&mut transaction, channel_id).await?;
    let row = fetch_message(&mut transaction, channel_id, message_id)
        .await?
        .ok_or(MessageError::MessageNotFound)?;
    if row.is_pin_notice {
        return Err(MessageError::Forbidden);
    }
    let current = row.into_message(channel_id)?;
    let message_key = message_id.to_string();
    let user_key = user.id.to_string();
    let query = if request.active {
        if current.reactions.as_ref().is_some_and(|reactions| {
            reactions.len() >= MAX_MESSAGE_REACTIONS
                && !reactions.iter().any(|entry| entry.emoji == emoji)
        }) {
            return Err(MessageError::InvalidRequest);
        }
        "INSERT INTO message_reactions (message_id, emoji, user_id) VALUES (?, ?, ?)
         ON CONFLICT (message_id, emoji, user_id) DO NOTHING"
    } else {
        "DELETE FROM message_reactions WHERE message_id = ? AND emoji = ? AND user_id = ?"
    };
    let outcome = sqlx::query(query)
        .bind(&message_key)
        .bind(emoji)
        .bind(user_key)
        .execute(&mut *transaction)
        .await?;
    if outcome.rows_affected() == 0 {
        transaction.commit().await?;
        return Ok(UpdateOutcome::Unchanged(current));
    }
    sqlx::query("UPDATE messages SET revision = revision + 1 WHERE id = ?")
        .bind(message_key)
        .execute(&mut *transaction)
        .await?;
    let updated = fetch_message(&mut transaction, channel_id, message_id)
        .await?
        .context("reaction target disappeared")?
        .into_message(channel_id)?;
    transaction.commit().await?;
    Ok(UpdateOutcome::Updated(updated))
}
