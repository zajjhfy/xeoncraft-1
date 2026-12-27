mod activities;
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
mod typing;
pub mod voice;

use anyhow::{Context, Result};
use config::Config;
use sqlx::SqlitePool;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::Duration,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!();
const MAX_CONCURRENT_IMAGE_DECODES: usize = 3;

pub struct Database {
    pub pool: SqlitePool,
    pub read_pool: SqlitePool,
    pub media_dir: PathBuf,
    pub server_id: Uuid,
}

pub fn media_dir(db_path: &Path) -> PathBuf {
    db_path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .join("media")
}

impl Database {
    pub async fn open(config: &Config) -> Result<Self> {
        let write_options = SqliteConnectOptions::new()
            .filename(&config.db_path)
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
            .busy_timeout(Duration::from_secs(5));
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(write_options)
            .await
            .context("open SQLite writer database")?;
        MIGRATOR.run(&pool).await.context("apply migrations")?;
        let server_id = channels::initialize(&pool, &config.seed_path).await?;
        let media_dir = media_dir(&config.db_path);
        let migrated = message_images::migrate_legacy_blobs(&pool, &media_dir).await?;
        if migrated > 0 {
            sqlx::query("VACUUM")
                .execute(&pool)
                .await
                .context("reclaim space after migrating legacy message image blobs")?;
        }
        let read_options = SqliteConnectOptions::new()
            .filename(&config.db_path)
            .read_only(true)
            .foreign_keys(true)
            .busy_timeout(Duration::from_secs(5));
        let read_pool = SqlitePoolOptions::new()
            .max_connections(16)
            .connect_with(read_options)
            .await
            .context("open SQLite reader database")?;
        Ok(Self {
            pool,
            read_pool,
            media_dir,
            server_id,
        })
    }

    pub async fn prune_orphaned_media(&self) -> Result<usize> {
        message_images::prune_orphans(&self.read_pool, &self.media_dir).await
    }
}

pub(crate) async fn acquire_image_decode_permit() -> OwnedSemaphorePermit {
    static SEMAPHORE: OnceLock<Arc<Semaphore>> = OnceLock::new();
    SEMAPHORE
        .get_or_init(|| Arc::new(Semaphore::new(MAX_CONCURRENT_IMAGE_DECODES)))
        .clone()
        .acquire_owned()
        .await
        .expect("image decode semaphore is never closed")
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
