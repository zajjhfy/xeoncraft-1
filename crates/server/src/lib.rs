pub mod auth;
pub mod backup;
mod channels;
pub mod config;
pub mod http;
mod message_images;
mod messages;
mod presence;
mod profiles;
mod read_states;
mod realtime;
pub mod voice;

use anyhow::{Context, Result};
use config::Config;
use sqlx::SqlitePool;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use std::time::Duration;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use uuid::Uuid;

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!();

pub struct Database {
    pub pool: SqlitePool,
    pub server_id: Uuid,
}

impl Database {
    pub async fn open(config: &Config) -> Result<Self> {
        let options = SqliteConnectOptions::new()
            .filename(&config.db_path)
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .busy_timeout(Duration::from_secs(5));
        let pool = SqlitePoolOptions::new()
            .max_connections(5)
            .connect_with(options)
            .await
            .context("open SQLite database")?;
        MIGRATOR.run(&pool).await.context("apply migrations")?;
        let server_id = channels::initialize(&pool, &config.seed_path).await?;
        Ok(Self { pool, server_id })
    }
}

pub(crate) fn now_ms() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

pub fn utc_iso(value_ms: i64) -> Result<String> {
    Ok(
        OffsetDateTime::from_unix_timestamp_nanos(i128::from(value_ms) * 1_000_000)?
            .format(&Rfc3339)?,
    )
}
