use crate::{auth, now_ms, utc_iso};
use anyhow::Context;
use protocol::{
    auth::User,
    messages::{
        MAX_MESSAGE_BODY_BYTES, Message, MessagePage, MessagePageQuery, SendMessageRequest,
    },
};
use sqlx::{FromRow, QueryBuilder, Sqlite, SqliteConnection, SqlitePool};
use uuid::Uuid;

const SELECT_MESSAGES: &str =
    "SELECT m.id, m.author_id, u.display_name, m.client_message_id, m.seq, m.body, m.created_at
     FROM messages AS m JOIN users AS u ON u.id = m.author_id WHERE m.channel_id = ";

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
    #[error("client message ID already exists with different body")]
    Conflict,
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
    client_message_id: String,
    seq: i64,
    body: String,
    created_at: i64,
}

impl MessageRow {
    fn into_message(self, channel_id: Uuid) -> anyhow::Result<Message> {
        Ok(Message {
            id: Uuid::parse_str(&self.id)?,
            channel_id,
            author: User {
                id: Uuid::parse_str(&self.author_id)?,
                display_name: self.display_name,
            },
            client_message_id: Uuid::parse_str(&self.client_message_id)?,
            seq: self.seq.to_string(),
            body: self.body,
            created_at: utc_iso(self.created_at)?,
        })
    }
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
    })
}

pub enum SendOutcome {
    Created(Message),
    Existing(Message),
}

pub async fn send(
    pool: &SqlitePool,
    token: &str,
    channel_id: Uuid,
    request: SendMessageRequest,
) -> Result<SendOutcome, MessageError> {
    if request.body.len() > MAX_MESSAGE_BODY_BYTES || request.body.trim().is_empty() {
        return Err(MessageError::InvalidRequest);
    }
    let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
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
        if row.body != request.body {
            return Err(MessageError::Conflict);
        }
        transaction.commit().await?;
        return Ok(SendOutcome::Existing(row.into_message(channel_id)?));
    }

    let seq = head.checked_add(1).context("channel sequence exhausted")?;
    let id = Uuid::new_v4();
    let created_at = now_ms();
    let timestamp = utc_iso(created_at)?;
    sqlx::query("UPDATE channels SET last_message_seq = ? WHERE id = ?")
        .bind(seq)
        .bind(channel_id.to_string())
        .execute(&mut *transaction)
        .await?;
    sqlx::query(
        "INSERT INTO messages (id, channel_id, author_id, client_message_id, seq, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(id.to_string())
    .bind(channel_id.to_string())
    .bind(author.id.to_string())
    .bind(request.client_message_id.to_string())
    .bind(seq)
    .bind(&request.body)
    .bind(created_at)
    .execute(&mut *transaction)
    .await?;
    transaction.commit().await?;

    Ok(SendOutcome::Created(Message {
        id,
        channel_id,
        author,
        client_message_id: request.client_message_id,
        seq: seq.to_string(),
        body: request.body,
        created_at: timestamp,
    }))
}
