use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
    response::Response,
};
use protocol::{
    ApiError, ErrorCode,
    auth::RedeemRequest,
    channels::Bootstrap,
    messages::{MAX_MESSAGE_BODY_BYTES, Message, MessagePage, SendMessageRequest},
};
use serde::de::DeserializeOwned;
use server::{Database, auth, config::Config, http};
use sqlx::{SqlitePool, migrate::Migrator, sqlite::SqliteConnectOptions};
use tempfile::TempDir;
use tower::ServiceExt;
use uuid::Uuid;

const SEED: &str = concat!(
    include_str!("../../../deploy/channels.toml"),
    "\n[[channels]]\nslug = 'other'\nname = 'Другой'\nkind = 'text'\nposition = 40\n",
);

struct TestServer {
    _directory: TempDir,
    config: Config,
    app: Router,
    pool: SqlitePool,
    text: Uuid,
    other: Uuid,
    voice: Uuid,
    token: String,
}

fn config(directory: &TempDir) -> Config {
    Config {
        db_path: directory.path().join("test.sqlite3"),
        seed_path: directory.path().join("channels.toml"),
        listen: "127.0.0.1:0".parse().unwrap(),
        trusted_caddy_ip: "127.0.0.1".parse().unwrap(),
        allowed_origins: vec!["https://tauri.localhost".parse().unwrap()],
        redeem_attempts: 10,
    }
}

impl TestServer {
    async fn new() -> Self {
        let directory = TempDir::new().unwrap();
        let config = config(&directory);
        tokio::fs::write(&config.seed_path, SEED).await.unwrap();
        let database = Database::open(&config).await.unwrap();
        let pool = database.pool.clone();
        let token = new_user(&pool, "Лена").await;
        let app = http::router(database, &config).await.unwrap();
        let bootstrap: Bootstrap = read_json(
            app.clone()
                .oneshot(request(
                    "GET",
                    "/api/v1/bootstrap".into(),
                    Some(&token),
                    None,
                ))
                .await
                .unwrap(),
        )
        .await;
        let channel = |slug| {
            bootstrap
                .channels
                .iter()
                .find(|row| row.slug == slug)
                .unwrap()
                .id
        };
        Self {
            _directory: directory,
            config,
            app,
            pool,
            text: channel("general"),
            other: channel("other"),
            voice: channel("voice"),
            token,
        }
    }
}

async fn new_user(pool: &SqlitePool, name: &str) -> String {
    let code = auth::issue_code(pool, auth::InviteFor::Registration { uses: 1 }, 5)
        .await
        .unwrap();
    auth::redeem(
        pool,
        RedeemRequest::Registration {
            code,
            nickname: Uuid::new_v4().simple().to_string(),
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

fn path(channel: Uuid, query: &str) -> String {
    format!("/api/v1/channels/{channel}/messages{query}")
}

fn request(
    method: &str,
    path: String,
    token: Option<&str>,
    message: Option<SendMessageRequest>,
) -> Request<Body> {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header("Origin", "https://tauri.localhost");
    if let Some(token) = token {
        request = request.header("Authorization", format!("Bearer {token}"));
    }
    if let Some(message) = message {
        request
            .header("Content-Type", "application/json")
            .body(Body::from(serde_json::to_vec(&message).unwrap()))
            .unwrap()
    } else {
        request.body(Body::empty()).unwrap()
    }
}

async fn read_json<T: DeserializeOwned>(response: Response) -> T {
    let bytes = to_bytes(response.into_body(), 2_500_000).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

async fn send(app: &Router, channel: Uuid, token: &str, id: Uuid, body: &str) -> Response {
    app.clone()
        .oneshot(request(
            "POST",
            path(channel, ""),
            Some(token),
            Some(SendMessageRequest {
                client_message_id: id,
                body: body.into(),
            }),
        ))
        .await
        .unwrap()
}

async fn read(app: &Router, channel: Uuid, token: Option<&str>, query: &str) -> Response {
    app.clone()
        .oneshot(request("GET", path(channel, query), token, None))
        .await
        .unwrap()
}

async fn assert_error(response: Response, status: StatusCode, code: ErrorCode) {
    assert_eq!(response.status(), status);
    assert_eq!(read_json::<ApiError>(response).await.code, code);
}

async fn page(app: &Router, channel: Uuid, token: &str, query: &str) -> MessagePage {
    let reply = read(app, channel, Some(token), query).await;
    assert_eq!(reply.status(), StatusCode::OK);
    read_json(reply).await
}

fn sequence(page: &MessagePage) -> Vec<i64> {
    page.messages
        .iter()
        .map(|message| message.seq.parse().unwrap())
        .collect()
}

#[tokio::test]
async fn routes_reject_invalid_sessions_channels_and_message_bodies() {
    let test = TestServer::new().await;
    let id = Uuid::new_v4();
    assert_error(
        read(&test.app, test.text, None, "").await,
        StatusCode::UNAUTHORIZED,
        ErrorCode::SessionInvalid,
    )
    .await;
    assert_error(
        send(&test.app, test.text, "invalid", id, "text").await,
        StatusCode::UNAUTHORIZED,
        ErrorCode::SessionInvalid,
    )
    .await;
    assert_error(
        read(&test.app, Uuid::new_v4(), Some(&test.token), "").await,
        StatusCode::NOT_FOUND,
        ErrorCode::ChannelNotFound,
    )
    .await;
    assert_error(
        send(&test.app, Uuid::new_v4(), &test.token, id, "text").await,
        StatusCode::NOT_FOUND,
        ErrorCode::ChannelNotFound,
    )
    .await;
    assert_error(
        read(&test.app, test.voice, Some(&test.token), "").await,
        StatusCode::FORBIDDEN,
        ErrorCode::ChannelNotText,
    )
    .await;
    assert_error(
        send(&test.app, test.voice, &test.token, id, "text").await,
        StatusCode::FORBIDDEN,
        ErrorCode::ChannelNotText,
    )
    .await;
    assert_error(
        test.app
            .clone()
            .oneshot(request(
                "GET",
                "/api/v1/channels/bad/messages".into(),
                Some(&test.token),
                None,
            ))
            .await
            .unwrap(),
        StatusCode::BAD_REQUEST,
        ErrorCode::InvalidRequest,
    )
    .await;

    let max = "🦀".repeat(MAX_MESSAGE_BODY_BYTES / 4);
    let too_large = format!("{max}a");
    for invalid in ["", " \r\n\t\u{85}", too_large.as_str()] {
        assert_error(
            send(&test.app, test.text, &test.token, id, invalid).await,
            StatusCode::BAD_REQUEST,
            ErrorCode::InvalidRequest,
        )
        .await;
    }
    let reply = send(&test.app, test.text, &test.token, id, &max).await;
    assert_eq!(reply.status(), StatusCode::CREATED);
    let message: Message = read_json(reply).await;
    assert_eq!(message.body, max);
    assert_eq!(message.seq, "1");

    // The full decoded limit must also fit when JSON escapes most bytes.
    let escaped = format!("{}x", "\u{0001}".repeat(MAX_MESSAGE_BODY_BYTES - 1));
    let reply = send(&test.app, test.text, &test.token, Uuid::new_v4(), &escaped).await;
    assert_eq!(reply.status(), StatusCode::CREATED);
    assert_eq!(read_json::<Message>(reply).await.body, escaped);
    assert!(auth::logout(&test.pool, &test.token).await.unwrap());
    assert_error(
        read(&test.app, test.text, Some(&test.token), "").await,
        StatusCode::UNAUTHORIZED,
        ErrorCode::SessionInvalid,
    )
    .await;
    assert_error(
        send(&test.app, test.text, &test.token, id, "text").await,
        StatusCode::UNAUTHORIZED,
        ErrorCode::SessionInvalid,
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_retries_share_a_message_and_sequences_are_scoped_to_channels() {
    let test = TestServer::new().await;
    let id = Uuid::new_v4();
    let send_to_text = |id, body| send(&test.app, test.text, &test.token, id, body);
    let (a, b) = tokio::join!(send_to_text(id, " exact "), send_to_text(id, " exact "));
    assert!(
        (a.status() == StatusCode::CREATED && b.status() == StatusCode::OK)
            || (b.status() == StatusCode::CREATED && a.status() == StatusCode::OK)
    );
    assert_eq!(
        read_json::<serde_json::Value>(a).await,
        read_json::<serde_json::Value>(b).await
    );
    assert_error(
        send_to_text(id, "exact").await,
        StatusCode::CONFLICT,
        ErrorCode::MessageConflict,
    )
    .await;
    let conflict_id = Uuid::new_v4();
    let (a, b) = tokio::join!(
        send_to_text(conflict_id, "a"),
        send_to_text(conflict_id, "b")
    );
    let mut codes = [a.status().as_u16(), b.status().as_u16()];
    codes.sort_unstable();
    assert_eq!(codes, [201, 409]);

    let other_reply = send(&test.app, test.other, &test.token, id, "other channel").await;
    assert_eq!(other_reply.status(), StatusCode::CREATED);
    assert_eq!(read_json::<Message>(other_reply).await.seq, "1");
    let other_author = new_user(&test.pool, "Дима").await;
    let reply = send(&test.app, test.text, &other_author, id, "other author").await;
    assert_eq!(reply.status(), StatusCode::CREATED);
    let message: Message = read_json(reply).await;
    assert_eq!(message.author.display_name, "Дима");
    assert_eq!(message.seq, "3");

    let mut concurrent = tokio::task::JoinSet::new();
    for _ in 0..10 {
        let app = test.app.clone();
        let token = test.token.clone();
        let channel = test.text;
        concurrent.spawn(async move {
            send(&app, channel, &token, Uuid::new_v4(), "distinct")
                .await
                .status()
        });
    }
    for code in concurrent.join_all().await {
        assert_eq!(code, StatusCode::CREATED);
    }
    let result = page(&test.app, test.text, &test.token, "").await;
    assert_eq!(sequence(&result), (1..=13).collect::<Vec<_>>());
    assert_eq!(result.messages[0].body, " exact ");
}

#[tokio::test]
async fn cursor_pages_are_ordered_and_after_pages_keep_their_snapshot() {
    let test = TestServer::new().await;
    let read_page = |query| page(&test.app, test.text, &test.token, query);
    let empty = read_page("").await;
    assert!(empty.messages.is_empty());
    assert_eq!(empty.snapshot_seq, "0");
    for query in [
        "?before=1&after=0",
        "?until=4",
        "?limit=0",
        "?limit=101",
        "?after=01",
        "?before=-1",
        "?after=9223372036854775808",
        "?after=%2B1",
        "?until=0&after=",
        "?unknown=1",
    ] {
        assert_error(
            read(&test.app, test.text, Some(&test.token), query).await,
            StatusCode::BAD_REQUEST,
            ErrorCode::InvalidRequest,
        )
        .await;
    }
    for _ in 0..105 {
        assert_eq!(
            send(&test.app, test.text, &test.token, Uuid::new_v4(), "item")
                .await
                .status(),
            StatusCode::CREATED,
        );
    }
    let latest = read_page("").await;
    assert_eq!(sequence(&latest), (56..=105).collect::<Vec<_>>());
    assert_eq!(latest.next_before.as_deref(), Some("56"));
    assert_eq!(latest.next_after, None);
    let earlier = read_page("?before=56&limit=100").await;
    assert_eq!(sequence(&earlier), (1..=55).collect::<Vec<_>>());
    assert_eq!(earlier.next_before, None);
    assert!(read_page("?before=1").await.messages.is_empty());

    let first = read_page("?after=0&limit=2").await;
    assert_eq!(sequence(&first), [1, 2]);
    assert_eq!(first.next_after.as_deref(), Some("2"));
    assert_eq!(first.snapshot_seq, "105");
    assert_eq!(
        send(&test.app, test.text, &test.token, Uuid::new_v4(), "later")
            .await
            .status(),
        StatusCode::CREATED
    );
    let middle = read_page("?after=2&until=105&limit=100").await;
    assert_eq!(sequence(&middle), (3..=102).collect::<Vec<_>>());
    assert_eq!(middle.next_after.as_deref(), Some("102"));
    assert_eq!(middle.snapshot_seq, "105");
    let last = read_page("?after=102&until=105").await;
    assert_eq!(sequence(&last), [103, 104, 105]);
    assert_eq!(last.next_after, None);
    assert_eq!(last.next_before, None);
    assert_eq!(last.snapshot_seq, "105");
    assert_eq!(sequence(&read_page("?after=105").await), [106]);
}

#[tokio::test]
async fn failed_insert_rolls_back_the_sequence_and_retry_survives_reopen() {
    let test = TestServer::new().await;
    sqlx::query("CREATE TRIGGER reject_message BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'fixture'); END")
        .execute(&test.pool).await.unwrap();
    let id = Uuid::new_v4();
    assert_error(
        send(&test.app, test.text, &test.token, id, "saved").await,
        StatusCode::SERVICE_UNAVAILABLE,
        ErrorCode::Unavailable,
    )
    .await;
    assert_eq!(
        page(&test.app, test.text, &test.token, "")
            .await
            .snapshot_seq,
        "0"
    );
    sqlx::query("DROP TRIGGER reject_message")
        .execute(&test.pool)
        .await
        .unwrap();
    let reply = send(&test.app, test.text, &test.token, id, "saved").await;
    assert_eq!(reply.status(), StatusCode::CREATED);
    let first: Message = read_json(reply).await;
    assert_eq!(first.seq, "1");

    test.pool.close().await;
    let app = http::router(Database::open(&test.config).await.unwrap(), &test.config)
        .await
        .unwrap();
    let persisted = page(&app, test.text, &test.token, "").await;
    assert_eq!(persisted.messages[0].id, first.id);
    let reply = send(&app, test.text, &test.token, id, "saved").await;
    assert_eq!(reply.status(), StatusCode::OK);
    assert_eq!(read_json::<Message>(reply).await.id, first.id);
    let reply = send(&app, test.text, &test.token, Uuid::new_v4(), "next").await;
    assert_eq!(read_json::<Message>(reply).await.seq, "2");
}

#[tokio::test]
async fn migration_preserves_slice_one_installation_channel_and_active_session() {
    let directory = TempDir::new().unwrap();
    let config = config(&directory);
    let old_migrations = directory.path().join("migrations");
    tokio::fs::create_dir(&old_migrations).await.unwrap();
    tokio::fs::write(
        old_migrations.join("0001_identity_and_channels.sql"),
        include_bytes!("../migrations/0001_identity_and_channels.sql"),
    )
    .await
    .unwrap();
    let pool = SqlitePool::connect_with(
        SqliteConnectOptions::new()
            .filename(&config.db_path)
            .create_if_missing(true),
    )
    .await
    .unwrap();
    Migrator::new(old_migrations)
        .await
        .unwrap()
        .run(&pool)
        .await
        .unwrap();
    let installation = Uuid::new_v4();
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO server_metadata (singleton, server_id, channels_seeded_at) VALUES (1, ?, 1)",
    )
    .bind(installation.to_string())
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO channels (id, slug, name, kind, position) VALUES (?, 'existing', 'Existing', 'text', 1)")
        .bind(channel.to_string()).execute(&pool).await.unwrap();
    let author = Uuid::new_v4();
    sqlx::query("INSERT INTO users (id, display_name, created_at) VALUES (?, ?, 1)")
        .bind(author.to_string())
        .bind("Срез 1")
        .execute(&pool)
        .await
        .unwrap();
    let code = auth::issue_code(&pool, auth::InviteFor::DeviceLogin { user_id: author }, 5)
        .await
        .unwrap();
    let token = auth::redeem(&pool, RedeemRequest::DeviceLogin { code })
        .await
        .unwrap()
        .token;
    pool.close().await;

    let database = Database::open(&config).await.unwrap();
    assert_eq!(database.server_id, installation);
    let app = http::router(database, &config).await.unwrap();
    let result = page(&app, channel, &token, "").await;
    assert_eq!(result.snapshot_seq, "0");
    let reply = send(&app, channel, &token, Uuid::new_v4(), "after migration").await;
    assert_eq!(reply.status(), StatusCode::CREATED);
    assert_eq!(
        read_json::<Message>(reply).await.author.display_name,
        "Срез 1"
    );
}

#[tokio::test]
async fn the_largest_sqlite_sequence_keeps_its_decimal_representation() {
    let test = TestServer::new().await;
    sqlx::query("UPDATE channels SET last_message_seq = ? WHERE id = ?")
        .bind(i64::MAX - 1)
        .bind(test.text.to_string())
        .execute(&test.pool)
        .await
        .unwrap();
    let id = Uuid::new_v4();
    let reply = send(&test.app, test.text, &test.token, id, "last").await;
    assert_eq!(reply.status(), StatusCode::CREATED);
    assert_eq!(read_json::<Message>(reply).await.seq, "9223372036854775807");
    let result = page(
        &test.app,
        test.text,
        &test.token,
        "?after=9223372036854775806",
    )
    .await;
    assert_eq!(result.snapshot_seq, "9223372036854775807");
    assert_eq!(sequence(&result), [i64::MAX]);
    assert_error(
        send(
            &test.app,
            test.text,
            &test.token,
            Uuid::new_v4(),
            "overflow",
        )
        .await,
        StatusCode::SERVICE_UNAVAILABLE,
        ErrorCode::Unavailable,
    )
    .await;
    let retry = send(&test.app, test.text, &test.token, id, "last").await;
    assert_eq!(retry.status(), StatusCode::OK);
}
