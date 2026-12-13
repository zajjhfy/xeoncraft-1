use crate::now_ms;
use anyhow::{Context, Result, ensure};
use protocol::channels::{Channel, ChannelKind};
use serde::Deserialize;
use sqlx::{FromRow, SqlitePool};
use std::{collections::HashSet, path::Path};
use uuid::Uuid;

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
            .bind(match channel.kind {
                ChannelKind::Text => "text",
                ChannelKind::Voice => "voice",
            })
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

#[derive(FromRow)]
struct ChannelRow {
    id: String,
    slug: String,
    name: String,
    kind: String,
    position: i32,
}

pub async fn list(pool: &SqlitePool) -> Result<Vec<Channel>> {
    let rows = sqlx::query_as::<_, ChannelRow>(
        "SELECT id, slug, name, kind, position FROM channels ORDER BY position, id",
    )
    .fetch_all(pool)
    .await?;
    rows.into_iter()
        .map(|row| {
            Ok(Channel {
                id: Uuid::parse_str(&row.id)?,
                slug: row.slug,
                name: row.name,
                kind: match row.kind.as_str() {
                    "text" => ChannelKind::Text,
                    "voice" => ChannelKind::Voice,
                    _ => anyhow::bail!("invalid channel kind in database"),
                },
                position: row.position,
            })
        })
        .collect()
}
