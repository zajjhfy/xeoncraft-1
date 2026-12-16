use protocol::auth::RedeemRequest;
use server::{Database, auth, backup, config::Config};
use std::path::Path;
use tempfile::TempDir;

fn config(directory: &Path) -> Config {
    Config {
        db_path: directory.join("xeoncraft.sqlite3"),
        seed_path: directory.join("channels.toml"),
        listen: "127.0.0.1:0".parse().unwrap(),
        trusted_caddy_ip: "127.0.0.1".parse().unwrap(),
        allowed_origins: vec!["https://tauri.localhost".parse().unwrap()],
        redeem_attempts: 10,
    }
}

async fn initialize(config: &Config) -> Database {
    tokio::fs::write(
        &config.seed_path,
        include_str!("../../../deploy/channels.toml"),
    )
    .await
    .unwrap();
    Database::open(config).await.unwrap()
}

async fn register(db: &Database, name: &str) -> String {
    let code = auth::issue_code(&db.pool, auth::InviteFor::Registration { uses: 1 }, 5)
        .await
        .unwrap();
    auth::redeem(
        &db.pool,
        RedeemRequest::Registration {
            code,
            nickname: uuid::Uuid::new_v4().simple().to_string(),
            display_name: Some(name.into()),
            status: None,
            bio: None,
            avatar_png: None,
        },
    )
    .await
    .unwrap()
    .token
}

#[tokio::test]
async fn online_backup_includes_wal_and_preserves_sessions_at_the_snapshot_boundary() {
    let source_dir = TempDir::new().unwrap();
    let target_dir = TempDir::new().unwrap();
    let source = config(source_dir.path());
    let target = config(target_dir.path());
    let db = initialize(&source).await;
    let active = register(&db, "Аня").await;
    assert!(
        source
            .db_path
            .with_extension("sqlite3-wal")
            .metadata()
            .unwrap()
            .len()
            > 0
    );

    let file = source_dir.path().join("snapshot with spaces.sqlite3");
    assert_eq!(
        backup::create(&source.db_path, &file).await.unwrap(),
        db.server_id
    );
    let after = register(&db, "Миша").await;
    assert!(backup::create(&source.db_path, &file).await.is_err());
    assert_eq!(
        backup::restore(&file, &target.db_path).await.unwrap(),
        db.server_id
    );
    assert!(!target.seed_path.exists());
    let migrated = Database::open(&target).await.unwrap();
    assert_eq!(migrated.server_id, db.server_id);
    assert_eq!(
        auth::session_user(&migrated.pool, &active)
            .await
            .unwrap()
            .unwrap()
            .display_name,
        "Аня"
    );
    assert!(
        auth::session_user(&migrated.pool, &after)
            .await
            .unwrap()
            .is_none()
    );
    assert!(backup::restore(&file, &target.db_path).await.is_err());
    migrated.pool.close().await;
    db.pool.close().await;
}

#[tokio::test]
async fn invalid_input_and_stale_sqlite_sidecars_do_not_publish_a_destination() {
    let workspace = TempDir::new().unwrap();
    let cfg = config(workspace.path());
    let invalid = workspace.path().join("invalid.sqlite3");
    tokio::fs::write(&invalid, b"not a database").await.unwrap();
    assert!(backup::restore(&invalid, &cfg.db_path).await.is_err());
    assert!(!cfg.db_path.exists());

    let invalid = workspace.path().join("wrong-schema.sqlite3");
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(&invalid)
        .create_if_missing(true);
    let other = sqlx::SqlitePool::connect_with(options).await.unwrap();
    sqlx::query("CREATE TABLE unrelated (id INTEGER)")
        .execute(&other)
        .await
        .unwrap();
    other.close().await;
    assert!(backup::restore(&invalid, &cfg.db_path).await.is_err());
    assert!(!cfg.db_path.exists());

    let wal = cfg.db_path.with_extension("sqlite3-wal");
    tokio::fs::write(&wal, b"old WAL").await.unwrap();
    let error = backup::restore(&invalid, &cfg.db_path).await.unwrap_err();
    assert!(
        error
            .to_string()
            .contains("destination SQLite volume must be empty")
    );
    assert_eq!(tokio::fs::read(wal).await.unwrap(), b"old WAL");
    assert!(!cfg.db_path.exists());
}
