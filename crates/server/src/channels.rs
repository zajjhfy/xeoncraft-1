use crate::{auth, message_images, now_ms};
use anyhow::{Context, Result, ensure};
use protocol::channels::{
    Channel, ChannelKind, CreateChannelRequest, MAX_CHANNEL_NAME_LENGTH, UpdateChannelRequest,
};
use serde::Deserialize;
use sqlx::{Executor, FromRow, Sqlite, SqlitePool};
use std::{collections::HashSet, path::Path};
use uuid::Uuid;

#[derive(Debug, thiserror::Error)]
pub enum ChannelError {
    #[error("invalid request")]
    InvalidRequest,
    #[error("invalid session")]
    InvalidSession,
    #[error("administrator role required")]
    AdminRequired,
    #[error("channel not found")]
    ChannelNotFound,
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

impl From<sqlx::Error> for ChannelError {
    fn from(error: sqlx::Error) -> Self {
        Self::Internal(error.into())
    }
}

fn kind_str(kind: ChannelKind) -> &'static str {
    match kind {
        ChannelKind::Text => "text",
        ChannelKind::Voice => "voice",
    }
}

fn validate_name(raw: &str) -> Result<&str, ChannelError> {
    let name = raw.trim();
    if name.is_empty()
        || name.chars().count() > MAX_CHANNEL_NAME_LENGTH
        || name.chars().any(char::is_control)
    {
        return Err(ChannelError::InvalidRequest);
    }
    Ok(name)
}

async fn require_admin<'e>(
    executor: impl Executor<'e, Database = Sqlite>,
    token: &str,
) -> Result<(), ChannelError> {
    let role = auth::session_role(executor, token)
        .await?
        .ok_or(ChannelError::InvalidSession)?;
    if !role.is_admin() {
        return Err(ChannelError::AdminRequired);
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Seed {
    channels: Vec<SeedChannel>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SeedChannel {
    slug: String,
    name: String,
    kind: ChannelKind,
    position: i32,
}

impl Seed {
    fn parse(source: &str) -> Result<Self> {
        let seed: Self = toml::from_str(source).context("invalid channels seed TOML")?;
        let mut slugs = HashSet::new();
        for channel in &seed.channels {
            ensure!(!channel.name.trim().is_empty(), "channel name is empty");
            ensure!(
                !channel.slug.is_empty()
                    && channel.slug.bytes().all(|byte| {
                        byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'
                    }),
                "channel slug must use lowercase ASCII letters, digits or hyphens"
            );
            ensure!(slugs.insert(&channel.slug), "duplicate channel slug");
        }
        ensure!(
            seed.channels
                .iter()
                .any(|channel| channel.kind == ChannelKind::Text),
            "channels seed must include a text channel"
        );
        Ok(seed)
    }
}

pub async fn initialize(pool: &SqlitePool, seed_path: &Path) -> Result<Uuid> {
    let mut transaction = pool.begin().await?;
    sqlx::query("INSERT INTO server_metadata (singleton, server_id) VALUES (1, ?) ON CONFLICT(singleton) DO NOTHING")
        .bind(Uuid::new_v4().to_string())
        .execute(&mut *transaction)
        .await?;
    let (server_id, seeded_at): (String, Option<i64>) = sqlx::query_as(
        "SELECT server_id, channels_seeded_at FROM server_metadata WHERE singleton = 1",
    )
    .fetch_one(&mut *transaction)
    .await?;
    if seeded_at.is_none() {
        let source = tokio::fs::read_to_string(seed_path)
            .await
            .with_context(|| format!("read channels seed at {}", seed_path.display()))?;
        for channel in Seed::parse(&source)?.channels {
            sqlx::query(
                "INSERT INTO channels (id, slug, name, kind, position) VALUES (?, ?, ?, ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(channel.slug)
            .bind(channel.name)
            .bind(kind_str(channel.kind))
            .bind(channel.position)
            .execute(&mut *transaction)
            .await?;
        }
        sqlx::query("UPDATE server_metadata SET channels_seeded_at = ? WHERE singleton = 1")
            .bind(now_ms())
            .execute(&mut *transaction)
            .await?;
    }
    transaction.commit().await?;
    Ok(Uuid::parse_str(&server_id)?)
}

pub async fn create(
    pool: &SqlitePool,
    token: &str,
    request: CreateChannelRequest,
) -> Result<Channel, ChannelError> {
    let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
    require_admin(&mut *transaction, token).await?;
    let name = validate_name(&request.name)?;
    let max_position: Option<i64> = sqlx::query_scalar("SELECT MAX(position) FROM channels")
        .fetch_one(&mut *transaction)
        .await?;
    let position = match max_position {
        None => 10,
        Some(max) => max
            .checked_add(10)
            .and_then(|next| i32::try_from(next).ok())
            .or_else(|| max.checked_add(1).and_then(|next| i32::try_from(next).ok()))
            .context("channel position overflow")?,
    };
    let id = Uuid::new_v4();
    let kind = kind_str(request.kind);
    let slug = format!("{kind}-{}", id.simple());
    sqlx::query("INSERT INTO channels (id, slug, name, kind, position) VALUES (?, ?, ?, ?, ?)")
        .bind(id.to_string())
        .bind(&slug)
        .bind(name)
        .bind(kind)
        .bind(position)
        .execute(&mut *transaction)
        .await?;
    transaction.commit().await?;
    Ok(Channel {
        id,
        slug,
        name: name.to_owned(),
        kind: request.kind,
        position,
    })
}

pub async fn update(
    pool: &SqlitePool,
    token: &str,
    channel_id: Uuid,
    request: UpdateChannelRequest,
) -> Result<Channel, ChannelError> {
    let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
    require_admin(&mut *transaction, token).await?;
    if request.name.is_none() && request.position.is_none() {
        return Err(ChannelError::InvalidRequest);
    }
    let name = request
        .name
        .as_deref()
        .map(validate_name)
        .transpose()?
        .map(str::to_owned);
    let row = sqlx::query_as::<_, ChannelRow>(
        "UPDATE channels
         SET name = COALESCE(?, name), position = COALESCE(?, position)
         WHERE id = ?
         RETURNING id, slug, name, kind, position",
    )
    .bind(name)
    .bind(request.position)
    .bind(channel_id.to_string())
    .fetch_optional(&mut *transaction)
    .await?
    .ok_or(ChannelError::ChannelNotFound)?;
    let channel = row.into_channel()?;
    transaction.commit().await?;
    Ok(channel)
}

pub async fn delete(
    pool: &SqlitePool,
    media_dir: &Path,
    token: &str,
    channel_id: Uuid,
) -> Result<Channel, ChannelError> {
    let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
    require_admin(&mut *transaction, token).await?;
    let id = channel_id.to_string();
    let row = sqlx::query_as::<_, ChannelRow>(
        "SELECT id, slug, name, kind, position FROM channels WHERE id = ?",
    )
    .bind(&id)
    .fetch_optional(&mut *transaction)
    .await?
    .ok_or(ChannelError::ChannelNotFound)?;
    let channel = row.into_channel()?;
    let image_ids: Vec<String> = sqlx::query_scalar(
        "SELECT mi.id FROM message_images AS mi
         JOIN messages AS m ON m.id = mi.message_id
         WHERE m.channel_id = ?",
    )
    .bind(&id)
    .fetch_all(&mut *transaction)
    .await?;
    sqlx::query("DELETE FROM messages WHERE channel_id = ?")
        .bind(&id)
        .execute(&mut *transaction)
        .await?;
    sqlx::query("DELETE FROM channels WHERE id = ?")
        .bind(&id)
        .execute(&mut *transaction)
        .await?;
    transaction.commit().await?;
    message_images::remove_files(media_dir, &image_ids).await;
    Ok(channel)
}

#[derive(FromRow)]
struct ChannelRow {
    id: String,
    slug: String,
    name: String,
    kind: String,
    position: i32,
}

impl ChannelRow {
    fn into_channel(self) -> Result<Channel> {
        Ok(Channel {
            id: Uuid::parse_str(&self.id)?,
            slug: self.slug,
            name: self.name,
            kind: match self.kind.as_str() {
                "text" => ChannelKind::Text,
                "voice" => ChannelKind::Voice,
                _ => anyhow::bail!("invalid channel kind in database"),
            },
            position: self.position,
        })
    }
}

pub async fn list(pool: &SqlitePool) -> Result<Vec<Channel>> {
    let rows = sqlx::query_as::<_, ChannelRow>(
        "SELECT id, slug, name, kind, position FROM channels ORDER BY position, id",
    )
    .fetch_all(pool)
    .await?;
    rows.into_iter().map(ChannelRow::into_channel).collect()
}

pub async fn is_text_channel(pool: &SqlitePool, channel_id: Uuid) -> sqlx::Result<bool> {
    let kind: Option<String> = sqlx::query_scalar("SELECT kind FROM channels WHERE id = ?")
        .bind(channel_id.to_string())
        .fetch_optional(pool)
        .await?;
    Ok(kind.as_deref() == Some("text"))
}
