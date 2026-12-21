use crate::{auth, now_ms};
use anyhow::Result;
use protocol::channels::{ChannelReadState, MarkChannelReadRequest};
use sqlx::{FromRow, SqliteConnection, SqlitePool};
use uuid::Uuid;

#[derive(Debug, thiserror::Error)]
pub enum ReadStateError {
    #[error("invalid request")]
    InvalidRequest,
    #[error("invalid session")]
    InvalidSession,
    #[error("channel not found")]
    ChannelNotFound,
    #[error("channel is not a text channel")]
    ChannelNotText,
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

impl From<sqlx::Error> for ReadStateError {
    fn from(error: sqlx::Error) -> Self {
        Self::Internal(error.into())
    }
}

pub struct MarkReadOutcome {
    pub user_id: Uuid,
    pub read_state: ChannelReadState,
    pub changed: bool,
}

#[derive(FromRow)]
struct ReadStateRow {
    channel_id: String,
    last_read_seq: i64,
    latest_seq: i64,
    unread_count: i64,
    first_unread_seq: Option<i64>,
}

impl ReadStateRow {
    fn into_read_state(self) -> Result<ChannelReadState> {
        let unread_count = u32::try_from(self.unread_count.max(0)).unwrap_or(u32::MAX);
        Ok(ChannelReadState {
            channel_id: Uuid::parse_str(&self.channel_id)?,
            last_read_seq: self.last_read_seq.to_string(),
            latest_seq: self.latest_seq.to_string(),
            unread_count,
            first_unread_seq: if unread_count > 0 {
                self.first_unread_seq.map(|seq| seq.to_string())
            } else {
                None
            },
        })
    }
}

fn parse_cursor(value: &str) -> Result<i64, ReadStateError> {
    if value.is_empty()
        || (value.len() > 1 && value.starts_with('0'))
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(ReadStateError::InvalidRequest);
    }
    value.parse().map_err(|_| ReadStateError::InvalidRequest)
}

pub async fn list(pool: &SqlitePool, user_id: Uuid) -> Result<Vec<ChannelReadState>> {
    let user_key = user_id.to_string();
    let rows = sqlx::query_as::<_, ReadStateRow>(
        "SELECT
            c.id AS channel_id,
            COALESCE(rs.last_read_seq, 0) AS last_read_seq,
            c.last_message_seq AS latest_seq,
            COUNT(m.seq) AS unread_count,
            MIN(m.seq) AS first_unread_seq
         FROM channels AS c
         LEFT JOIN channel_read_states AS rs
           ON rs.channel_id = c.id AND rs.user_id = ?
         LEFT JOIN messages AS m
           ON m.channel_id = c.id
          AND m.seq > COALESCE(rs.last_read_seq, 0)
          AND m.author_id != ?
          AND m.is_pin_notice = 0
         WHERE c.kind = 'text'
         GROUP BY c.id
         ORDER BY c.position, c.id",
    )
    .bind(&user_key)
    .bind(&user_key)
    .fetch_all(pool)
    .await?;
    rows.into_iter()
        .map(ReadStateRow::into_read_state)
        .collect()
}

pub async fn get_in_tx(
    connection: &mut SqliteConnection,
    user_id: Uuid,
    channel_id: Uuid,
) -> Result<ChannelReadState> {
    let user_key = user_id.to_string();
    let channel_key = channel_id.to_string();
    let row = sqlx::query_as::<_, ReadStateRow>(
        "SELECT
            c.id AS channel_id,
            COALESCE(rs.last_read_seq, 0) AS last_read_seq,
            c.last_message_seq AS latest_seq,
            COUNT(m.seq) AS unread_count,
            MIN(m.seq) AS first_unread_seq
         FROM channels AS c
         LEFT JOIN channel_read_states AS rs
           ON rs.channel_id = c.id AND rs.user_id = ?
         LEFT JOIN messages AS m
           ON m.channel_id = c.id
          AND m.seq > COALESCE(rs.last_read_seq, 0)
          AND m.author_id != ?
          AND m.is_pin_notice = 0
         WHERE c.id = ? AND c.kind = 'text'
         GROUP BY c.id",
    )
    .bind(&user_key)
    .bind(&user_key)
    .bind(&channel_key)
    .fetch_one(connection)
    .await?;
    row.into_read_state()
}

pub async fn advance_in_tx(
    connection: &mut SqliteConnection,
    user_id: Uuid,
    channel_id: Uuid,
    target_seq: i64,
    now: i64,
) -> Result<(ChannelReadState, bool)> {
    let user_key = user_id.to_string();
    let channel_key = channel_id.to_string();
    let previous: Option<i64> = sqlx::query_scalar(
        "SELECT last_read_seq FROM channel_read_states WHERE user_id = ? AND channel_id = ?",
    )
    .bind(&user_key)
    .bind(&channel_key)
    .fetch_optional(&mut *connection)
    .await?;
    let current = previous.unwrap_or(0);
    let changed = target_seq > current;
    if changed {
        sqlx::query(
            "INSERT INTO channel_read_states (user_id, channel_id, last_read_seq, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (user_id, channel_id) DO UPDATE
             SET last_read_seq = excluded.last_read_seq, updated_at = excluded.updated_at
             WHERE excluded.last_read_seq > channel_read_states.last_read_seq",
        )
        .bind(&user_key)
        .bind(&channel_key)
        .bind(target_seq)
        .bind(now)
        .execute(&mut *connection)
        .await?;
    }
    let state = get_in_tx(connection, user_id, channel_id).await?;
    Ok((state, changed))
}

pub async fn mark_read(
    read_pool: &SqlitePool,
    write_pool: &SqlitePool,
    token: &str,
    channel_id: Uuid,
    request: MarkChannelReadRequest,
) -> Result<MarkReadOutcome, ReadStateError> {
    let requested_seq = parse_cursor(&request.last_read_seq)?;
    // Short-circuit no-op mark_read calls on the read pool without acquiring SQLite's write lock.
    let user = auth::session_user(read_pool, token)
        .await?
        .ok_or(ReadStateError::InvalidSession)?;
    let user_key = user.id.to_string();
    let channel_key = channel_id.to_string();
    let (kind, head, current): (String, i64, i64) = sqlx::query_as(
        "SELECT c.kind, c.last_message_seq, COALESCE(rs.last_read_seq, 0)
         FROM channels AS c
         LEFT JOIN channel_read_states AS rs
           ON rs.channel_id = c.id AND rs.user_id = ?
         WHERE c.id = ?",
    )
    .bind(&user_key)
    .bind(&channel_key)
    .fetch_optional(read_pool)
    .await?
    .ok_or(ReadStateError::ChannelNotFound)?;
    if kind != "text" {
        return Err(ReadStateError::ChannelNotText);
    }
    if requested_seq.min(head) <= current {
        let mut reader = read_pool.acquire().await?;
        let read_state = get_in_tx(&mut reader, user.id, channel_id).await?;
        return Ok(MarkReadOutcome {
            user_id: user.id,
            read_state,
            changed: false,
        });
    }

    let mut transaction = write_pool.begin_with("BEGIN IMMEDIATE").await?;
    let user = auth::session_user(&mut *transaction, token)
        .await?
        .ok_or(ReadStateError::InvalidSession)?;
    let (kind, head): (String, i64) =
        sqlx::query_as("SELECT kind, last_message_seq FROM channels WHERE id = ?")
            .bind(&channel_key)
            .fetch_optional(&mut *transaction)
            .await?
            .ok_or(ReadStateError::ChannelNotFound)?;
    if kind != "text" {
        return Err(ReadStateError::ChannelNotText);
    }
    let clamped = requested_seq.min(head);
    let (read_state, changed) =
        advance_in_tx(&mut transaction, user.id, channel_id, clamped, now_ms()).await?;
    transaction.commit().await?;
    Ok(MarkReadOutcome {
        user_id: user.id,
        read_state,
        changed,
    })
}

pub async fn seed_for_new_user(
    connection: &mut SqliteConnection,
    user_id: &str,
    now: i64,
) -> Result<()> {
    let has_table: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channel_read_states')",
    )
    .fetch_one(&mut *connection)
    .await?;
    if !has_table {
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO channel_read_states (user_id, channel_id, last_read_seq, updated_at)
         SELECT ?, id, last_message_seq, ?
         FROM channels
         WHERE kind = 'text' AND last_message_seq > 0",
    )
    .bind(user_id)
    .bind(now)
    .execute(connection)
    .await?;
    Ok(())
}
