use crate::MIGRATOR;
use anyhow::{Context, Result, ensure};
use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};
use std::{ffi::OsString, fs, io::ErrorKind, path::Path, time::Duration};
use tempfile::NamedTempFile;
use uuid::Uuid;

pub async fn create(database: &Path, output: &Path) -> Result<Uuid> {
    snapshot(database, output).await
}

pub async fn restore(input: &Path, database: &Path) -> Result<Uuid> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut path = OsString::from(database.as_os_str());
        path.push(suffix);
        require_missing(Path::new(&path)).context("destination SQLite volume must be empty")?;
    }
    let mut source = read_only(input).await?;
    verify(&mut source)
        .await
        .context("validate backup before restore")?;
    source.close().await?;
    snapshot(input, database).await
}

async fn snapshot(source: &Path, destination: &Path) -> Result<Uuid> {
    require_missing(destination)?;
    let directory = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let temporary =
        NamedTempFile::new_in(directory).context("create a private temporary SQLite file")?;
    let output = temporary
        .path()
        .to_str()
        .context("SQLite output path must be UTF-8")?;
    let mut database = read_only(source).await?;
    sqlx::query("VACUUM INTO ?")
        .bind(output)
        .execute(&mut database)
        .await
        .context("create a consistent SQLite snapshot")?;
    database.close().await?;

    let mut copy = read_only(temporary.path()).await?;
    let server_id = verify(&mut copy)
        .await
        .context("validate SQLite snapshot")?;
    copy.close().await?;
    temporary
        .as_file()
        .sync_all()
        .context("flush SQLite snapshot")?;
    temporary
        .persist_noclobber(destination)
        .context("publish snapshot to a new file")?;
    #[cfg(unix)]
    fs::File::open(directory)?
        .sync_all()
        .context("flush SQLite snapshot directory")?;
    Ok(server_id)
}

async fn read_only(path: &Path) -> Result<SqliteConnection> {
    SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(path)
            .read_only(true)
            .busy_timeout(Duration::from_secs(5)),
    )
    .await
    .with_context(|| format!("open SQLite file for reading at {}", path.display()))
}

async fn verify(database: &mut SqliteConnection) -> Result<Uuid> {
    let integrity = sqlx::query_scalar::<_, String>("PRAGMA integrity_check")
        .fetch_all(&mut *database)
        .await?;
    ensure!(integrity == ["ok"], "SQLite integrity check failed");
    ensure!(
        sqlx::query("PRAGMA foreign_key_check")
            .fetch_optional(&mut *database)
            .await?
            .is_none(),
        "SQLite foreign key check failed"
    );
    let applied = sqlx::query_as::<_, (i64, Vec<u8>, bool)>(
        "SELECT version, checksum, success FROM _sqlx_migrations ORDER BY version",
    )
    .fetch_all(&mut *database)
    .await?;
    ensure!(
        applied.len() == MIGRATOR.iter().count()
            && applied.iter().zip(MIGRATOR.iter()).all(
                |((version, checksum, success), migration)| *success
                    && *version == migration.version
                    && checksum.as_slice() == migration.checksum.as_ref()
            ),
        "SQLite backup requires the same Xeoncraft schema version"
    );
    let server_id = sqlx::query_scalar::<_, String>(
        "SELECT server_id FROM server_metadata WHERE singleton = 1 AND channels_seeded_at IS NOT NULL",
    ).fetch_one(&mut *database).await?;
    Ok(Uuid::parse_str(&server_id)?)
}

fn require_missing(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => anyhow::bail!("refusing to overwrite {}", path.display()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).with_context(|| format!("inspect {}", path.display())),
    }
}
