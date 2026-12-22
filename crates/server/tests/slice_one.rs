use axum::{
    Router,
    body::{Body, to_bytes},
    extract::ConnectInfo,
    http::{Method, Request, StatusCode},
    response::Response,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ImageFormat, Rgba, RgbaImage};
use protocol::{
    ApiError, ErrorCode, ServerInfo,
    auth::{
        AVATAR_SIZE, AccountProfile, MAX_AVATAR_SOURCE_BYTES, MIN_AVATAR_DIMENSION, RedeemRequest,
        Role, SessionGrant,
    },
    channels::Bootstrap,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use server::{
    Database,
    auth::{self, InviteFor, RedeemError},
    config::Config,
    http,
};
use std::net::SocketAddr;
use tempfile::TempDir;
use tower::ServiceExt;
use uuid::Uuid;

const ORIGIN: &str = "https://tauri.localhost";
const PROXY: &str = "172.30.77.2:40000";
const SEED: &str = include_str!("../../../deploy/channels.toml");

async fn fixture() -> (TempDir, Config, Database) {
    let dir = TempDir::new().unwrap();
    let config = Config {
        db_path: dir.path().join("test.sqlite3"),
        seed_path: dir.path().join("channels.toml"),
        listen: "127.0.0.1:0".parse().unwrap(),
        trusted_caddy_ip: "172.30.77.2".parse().unwrap(),
        allowed_origins: vec![ORIGIN.parse().unwrap()],
        redeem_attempts: 2,
    };
    tokio::fs::write(&config.seed_path, SEED).await.unwrap();
    let db = Database::open(&config).await.unwrap();
    (dir, config, db)
}

fn registration(code: &str) -> RedeemRequest {
    RedeemRequest::Registration {
        code: code.to_owned(),
        nickname: "lena".into(),
        display_name: Some("Лена".into()),
        status: None,
        bio: None,
        avatar_png: None,
    }
}

async fn json_body<T: DeserializeOwned>(response: Response) -> T {
    let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

async fn send(app: &Router, mut request: Request<Body>, peer: &str) -> Response {
    request
        .extensions_mut()
        .insert(ConnectInfo(peer.parse::<SocketAddr>().unwrap()));
    app.clone().oneshot(request).await.unwrap()
}

fn redeem_request(origin: &str, ip: Option<&str>, body: Value) -> Request<Body> {
    let mut request = Request::post("/api/v1/auth/redeem")
        .header("Content-Type", "application/json")
        .header("Origin", origin);
    if let Some(ip) = ip {
        request = request.header("X-Real-IP", ip);
    }
    request.body(Body::from(body.to_string())).unwrap()
}

fn account_request(method: Method, path: &str, token: Option<&str>, body: Value) -> Request<Body> {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header("Origin", ORIGIN);
    if let Some(token) = token {
        request = request.header("Authorization", format!("Bearer {token}"));
    }
    if body.is_null() {
        request.body(Body::empty()).unwrap()
    } else {
        request
            .header("Content-Type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    }
}

fn png_avatar(size: u32) -> String {
    let mut png = Vec::new();
    let mut encoder = png::Encoder::new(&mut png, size, size);
    encoder.set_compression(png::Compression::NoCompression);
    let mut writer = encoder.write_header().unwrap();
    writer
        .write_image_data(&vec![128; (size * size) as usize])
        .unwrap();
    writer.finish().unwrap();
    STANDARD.encode(png)
}

fn encoded_image(width: u32, height: u32, format: ImageFormat) -> String {
    let image = RgbaImage::from_pixel(width, height, Rgba([60, 140, 80, 255]));
    let mut bytes = Vec::new();
    match format {
        ImageFormat::Jpeg => {
            image::DynamicImage::ImageRgba8(image)
                .to_rgb8()
                .write_to(&mut std::io::Cursor::new(&mut bytes), ImageFormat::Jpeg)
                .unwrap();
        }
        other => {
            image
                .write_to(&mut std::io::Cursor::new(&mut bytes), other)
                .unwrap();
        }
    }
    STANDARD.encode(bytes)
}

fn apng_avatar(size: u32) -> String {
    let mut png = Vec::new();
    let mut encoder = png::Encoder::new(&mut png, size, size);
    encoder.set_animated(2, 0).unwrap();
    let mut writer = encoder.write_header().unwrap();
    let frame = vec![128; (size * size) as usize];
    writer.write_image_data(&frame).unwrap();
    writer.write_image_data(&frame).unwrap();
    writer.finish().unwrap();
    STANDARD.encode(png)
}

fn animated_webp_avatar() -> String {
    // Minimal RIFF/WEBP with VP8X animation flag (0x02) + ANIM chunk.
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&0u32.to_le_bytes()); // patched below
    bytes.extend_from_slice(b"WEBP");
    bytes.extend_from_slice(b"VP8X");
    bytes.extend_from_slice(&10u32.to_le_bytes());
    bytes.push(0x02); // animation bit
    bytes.extend_from_slice(&[0u8; 3]);
    // Canvas width - 1 = 127 (128 px), height - 1 = 127 (128 px), 24-bit LE each
    bytes.extend_from_slice(&[127, 0, 0, 127, 0, 0]);
    bytes.extend_from_slice(b"ANIM");
    bytes.extend_from_slice(&6u32.to_le_bytes());
    bytes.extend_from_slice(&[0u8; 6]);
    let riff_size = (bytes.len() - 8) as u32;
    bytes[4..8].copy_from_slice(&riff_size.to_le_bytes());
    STANDARD.encode(bytes)
}

#[tokio::test]
async fn avatar_validation_enforces_static_formats_min_size_and_replaces_old_version() {
    let (_dir, config, db) = fixture().await;
    let code = auth::issue_code(&db.pool, InviteFor::Registration { uses: 1 }, 5)
        .await
        .unwrap();
    let grant = auth::redeem(&db.pool, registration(&code)).await.unwrap();
    let app = http::router(db, &config).await.unwrap();

    // Reject too small, GIF, animated PNG, animated WebP, corrupt, and >8 MiB payloads.
    for bad in [
        png_avatar(MIN_AVATAR_DIMENSION - 1),
        encoded_image(
            MIN_AVATAR_DIMENSION,
            MIN_AVATAR_DIMENSION - 1,
            ImageFormat::Png,
        ),
        encoded_image(256, 256, ImageFormat::Gif),
        apng_avatar(256),
        animated_webp_avatar(),
        STANDARD.encode(b"not an image"),
    ] {
        let reply = send(
            &app,
            account_request(
                Method::POST,
                "/api/v1/profile",
                Some(&grant.token),
                json!({ "avatar": { "action": "replace", "png": bad } }),
            ),
            PROXY,
        )
        .await;
        assert_eq!(reply.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            json_body::<ApiError>(reply).await.code,
            ErrorCode::InvalidAvatar
        );
    }

    let oversized = STANDARD.encode(vec![0u8; MAX_AVATAR_SOURCE_BYTES + 1]);
    let too_big = send(
        &app,
        account_request(
            Method::POST,
            "/api/v1/profile",
            Some(&grant.token),
            json!({ "avatar": { "action": "replace", "png": oversized } }),
        ),
        PROXY,
    )
    .await;
    assert_eq!(too_big.status(), StatusCode::BAD_REQUEST);

    // Static JPEG >= 128x128 normalizes to 512x512 PNG.
    let jpeg_reply = send(
        &app,
        account_request(
            Method::POST,
            "/api/v1/profile",
            Some(&grant.token),
            json!({ "avatar": { "action": "replace", "png": encoded_image(320, 200, ImageFormat::Jpeg) } }),
        ),
        PROXY,
    )
    .await;
    assert_eq!(jpeg_reply.status(), StatusCode::OK);
    let first_id = json_body::<AccountProfile>(jpeg_reply)
        .await
        .user
        .avatar_id
        .unwrap();

    // Static WebP >= 128x128 replaces old avatar and invalidates the old UUID.
    let webp_reply = send(
        &app,
        account_request(
            Method::POST,
            "/api/v1/profile",
            Some(&grant.token),
            json!({ "avatar": { "action": "replace", "png": encoded_image(256, 256, ImageFormat::WebP) } }),
        ),
        PROXY,
    )
    .await;
    assert_eq!(webp_reply.status(), StatusCode::OK);
    let second_id = json_body::<AccountProfile>(webp_reply)
        .await
        .user
        .avatar_id
        .unwrap();
    assert_ne!(first_id, second_id);

    let old_avatar = send(
        &app,
        account_request(
            Method::GET,
            &format!("/api/v1/avatars/{first_id}"),
            Some(&grant.token),
            Value::Null,
        ),
        PROXY,
    )
    .await;
    assert_eq!(old_avatar.status(), StatusCode::NOT_FOUND);

    let new_avatar = send(
        &app,
        account_request(
            Method::GET,
            &format!("/api/v1/avatars/{second_id}"),
            Some(&grant.token),
            Value::Null,
        ),
        PROXY,
    )
    .await;
    assert_eq!(new_avatar.status(), StatusCode::OK);
    assert_eq!(new_avatar.headers()["Content-Type"], "image/png");
    let body = to_bytes(new_avatar.into_body(), MAX_AVATAR_SOURCE_BYTES)
        .await
        .unwrap();
    let header = png::Decoder::new(std::io::Cursor::new(body))
        .read_info()
        .unwrap();
    assert_eq!(
        (header.info().width, header.info().height),
        (AVATAR_SIZE, AVATAR_SIZE)
    );
}

#[tokio::test]
async fn registration_conflict_rolls_back_the_invite_and_never_grants_admin_by_nickname() {
    let (_dir, _config, db) = fixture().await;
    let code = auth::issue_code(&db.pool, InviteFor::Registration { uses: 2 }, 5)
        .await
        .unwrap();
    let register = |nickname: &str| RedeemRequest::Registration {
        code: code.clone(),
        nickname: nickname.into(),
        display_name: None,
        status: None,
        bio: None,
        avatar_png: None,
    };
    let (first, second) = tokio::join!(
        auth::redeem(&db.pool, register("Zajjhfy")),
        auth::redeem(&db.pool, register("zajjhfy")),
    );
    assert!(matches!(
        (first, second),
        (Ok(_), Err(RedeemError::NicknameTaken)) | (Err(RedeemError::NicknameTaken), Ok(_))
    ));
    auth::redeem(&db.pool, register("another")).await.unwrap();
    let profiles = auth::users(&db.pool).await.unwrap();
    let owner = profiles
        .iter()
        .find(|profile| profile.nickname == "zajjhfy")
        .unwrap();
    assert_eq!(owner.user.display_name, "zajjhfy");
    assert_eq!(owner.role, Role::Member);
    assert!(
        auth::set_role(&db.pool, owner.user.id, Role::Admin)
            .await
            .unwrap()
    );
    assert!(
        auth::users(&db.pool)
            .await
            .unwrap()
            .iter()
            .any(|profile| { profile.user.id == owner.user.id && profile.role == Role::Admin })
    );
}

#[tokio::test]
async fn profiles_own_their_fields_and_share_checked_avatars_only_with_sessions() {
    let (_dir, mut config, db) = fixture().await;
    config.redeem_attempts = 10;
    let code = auth::issue_code(&db.pool, InviteFor::Registration { uses: 1 }, 5)
        .await
        .unwrap();
    let reader_code = auth::issue_code(&db.pool, InviteFor::Registration { uses: 1 }, 5)
        .await
        .unwrap();
    let reader = auth::redeem(&db.pool, registration(&reader_code))
        .await
        .unwrap();
    let app = http::router(db, &config).await.unwrap();
    let invalid = send(&app, redeem_request(ORIGIN, Some("100.64.0.1"), json!({
        "purpose": "registration", "code": code, "nickname": "profile_owner", "avatar_png": png_avatar(16),
    })), PROXY).await;
    assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        json_body::<ApiError>(invalid).await.code,
        ErrorCode::InvalidAvatar
    );

    let registered = send(
        &app,
        redeem_request(
            ORIGIN,
            Some("100.64.0.1"),
            json!({
                "purpose": "registration", "code": code, "nickname": "profile_owner",
                "display_name": " Псевдоним ", "status": "Дома", "bio": "Обо мне\nВторая строка",
                "avatar_png": png_avatar(AVATAR_SIZE),
            }),
        ),
        PROXY,
    )
    .await;
    assert_eq!(registered.status(), StatusCode::OK);
    let grant: SessionGrant = json_body(registered).await;
    let bootstrap = send(
        &app,
        account_request(
            Method::GET,
            "/api/v1/bootstrap",
            Some(&grant.token),
            Value::Null,
        ),
        PROXY,
    )
    .await;
    let initial = json_body::<Bootstrap>(bootstrap).await.user;
    assert_eq!(initial.user.display_name, "Псевдоним");
    assert_eq!(initial.status.as_deref(), Some("Дома"));
    assert_eq!(initial.bio.as_deref(), Some("Обо мне\nВторая строка"));
    let avatar_path = format!("/api/v1/avatars/{}", initial.user.avatar_id.unwrap());
    let profile_path = format!("/api/v1/users/{}", initial.user.id);

    for path in [avatar_path.as_str(), profile_path.as_str(), "/api/v1/users"] {
        let denied = send(
            &app,
            account_request(Method::GET, path, None, Value::Null),
            PROXY,
        )
        .await;
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
    }
    let roster = send(
        &app,
        account_request(
            Method::GET,
            "/api/v1/users",
            Some(&reader.token),
            Value::Null,
        ),
        PROXY,
    )
    .await;
    assert_eq!(roster.status(), StatusCode::OK);
    let members = json_body::<Vec<Value>>(roster).await;
    assert!(members.contains(&json!({
        "id": initial.user.id, "display_name": initial.user.display_name,
        "nickname": initial.nickname,
        "avatar_id": initial.user.avatar_id, "status": "Дома",
    })));
    let profile = send(
        &app,
        account_request(Method::GET, &profile_path, Some(&reader.token), Value::Null),
        PROXY,
    )
    .await;
    assert_eq!(
        json_body::<AccountProfile>(profile).await.user.id,
        initial.user.id
    );
    let avatar = send(
        &app,
        account_request(Method::GET, &avatar_path, Some(&reader.token), Value::Null),
        PROXY,
    )
    .await;
    assert_eq!(avatar.status(), StatusCode::OK);
    assert_eq!(avatar.headers()["Content-Type"], "image/png");
    assert_eq!(avatar.headers()["Cache-Control"], "no-store");
    let image = to_bytes(avatar.into_body(), 4 * 1024 * 1024).await.unwrap();
    let header = png::Decoder::new(std::io::Cursor::new(image))
        .read_info()
        .unwrap();
    assert_eq!(
        (header.info().width, header.info().height),
        (AVATAR_SIZE, AVATAR_SIZE)
    );

    for field in [
        json!({"role": "admin"}),
        json!({"nickname": "new_nick"}),
        json!({"id": initial.user.id}),
    ] {
        let reply = send(
            &app,
            account_request(Method::POST, "/api/v1/profile", Some(&grant.token), field),
            PROXY,
        )
        .await;
        assert_eq!(reply.status(), StatusCode::BAD_REQUEST);
    }
    let saved = send(
        &app,
        account_request(
            Method::POST,
            "/api/v1/profile",
            Some(&grant.token),
            json!({
                "display_name": "Обновлённый", "status": " ", "bio": "Описание",
            }),
        ),
        PROXY,
    )
    .await;
    let saved = json_body::<AccountProfile>(saved).await;
    assert_eq!(saved.user.display_name, "Обновлённый");
    assert_eq!(saved.status, None);
    assert_eq!(saved.user.avatar_id, initial.user.avatar_id);
    let reset = send(
        &app,
        account_request(
            Method::POST,
            "/api/v1/profile",
            Some(&grant.token),
            json!({
                "avatar": {"action": "remove"},
            }),
        ),
        PROXY,
    )
    .await;
    let reset = json_body::<AccountProfile>(reset).await;
    assert_eq!(reset.user.display_name, reset.nickname);
    assert_eq!(reset.role, Role::Member);
    assert_eq!(reset.bio, None);
    assert_eq!(reset.user.avatar_id, None);
    let removed = send(
        &app,
        account_request(Method::GET, &avatar_path, Some(&reader.token), Value::Null),
        PROXY,
    )
    .await;
    assert_eq!(removed.status(), StatusCode::NOT_FOUND);

    let signed_out = send(
        &app,
        account_request(
            Method::POST,
            "/api/v1/auth/logout",
            Some(&reader.token),
            Value::Null,
        ),
        PROXY,
    )
    .await;
    assert_eq!(signed_out.status(), StatusCode::NO_CONTENT);
    let roster = send(
        &app,
        account_request(
            Method::GET,
            "/api/v1/users",
            Some(&grant.token),
            Value::Null,
        ),
        PROXY,
    )
    .await;
    assert_eq!(roster.status(), StatusCode::OK);
    assert_eq!(roster.headers()["Cache-Control"], "no-store");
    let members = json_body::<Vec<Value>>(roster).await;
    assert_eq!(members.len(), 2);
    assert!(
        members
            .iter()
            .any(|member| member["display_name"] == "Лена")
    );
    assert!(members.contains(&json!({
        "id": reset.user.id, "display_name": reset.nickname, "nickname": reset.nickname,
    })));
}

#[tokio::test]
async fn profile_migration_preserves_existing_ids_sessions_and_display_names() {
    use sqlx::migrate::Migrate;
    let (_dir, config, _) = fixture().await;
    let config = Config {
        db_path: config.db_path.with_file_name("previous.sqlite3"),
        ..config
    };
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(&config.db_path)
                .create_if_missing(true),
        )
        .await
        .unwrap();
    let mut connection = pool.acquire().await.unwrap();
    connection.ensure_migrations_table().await.unwrap();
    for migration in sqlx::migrate!("./migrations")
        .iter()
        .filter(|migration| migration.version < 3)
    {
        connection.apply(migration).await.unwrap();
    }
    let existing = Uuid::new_v4();
    let duplicate = Uuid::new_v4();
    for (id, name) in [
        (existing, "Zajjhfy"),
        (Uuid::new_v4(), "mcDead"),
        (duplicate, "Lena"),
        (Uuid::new_v4(), "lena"),
        (Uuid::new_v4(), "Лена"),
    ] {
        sqlx::query("INSERT INTO users (id, display_name, created_at) VALUES (?, ?, 0)")
            .bind(id.to_string())
            .bind(name)
            .execute(&mut *connection)
            .await
            .unwrap();
    }
    drop(connection);
    let code = auth::issue_code(&pool, InviteFor::DeviceLogin { user_id: existing }, 5)
        .await
        .unwrap();
    let session = auth::redeem(&pool, RedeemRequest::DeviceLogin { code })
        .await
        .unwrap();
    pool.close().await;
    let upgraded = Database::open(&config).await.unwrap();
    let user = auth::session_user(&upgraded.pool, &session.token)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(user.id, existing);
    assert_eq!(user.display_name, "Zajjhfy");
    let profiles = auth::users(&upgraded.pool).await.unwrap();
    assert!(
        profiles
            .iter()
            .any(|profile| profile.user.id == existing && profile.nickname == "zajjhfy")
    );
    assert!(profiles.iter().any(|profile| profile.user.id == duplicate
        && profile.nickname == duplicate.simple().to_string()));
    for profile in profiles {
        assert_eq!(
            profile.role,
            match profile.nickname.as_str() {
                "zajjhfy" => Role::Founder,
                "mcdead" => Role::Admin,
                _ => Role::Member,
            }
        );
    }
    assert!(
        auth::set_role(&upgraded.pool, existing, Role::Member)
            .await
            .is_err()
    );
    let reopened = Database::open(&config).await.unwrap();
    assert_eq!(
        auth::users(&reopened.pool)
            .await
            .unwrap()
            .iter()
            .filter(|p| p.role == Role::Founder)
            .count(),
        1
    );
}

#[tokio::test]
async fn initial_catalog_is_imported_atomically_and_survives_restarts() {
    let (_dir, config, db) = fixture().await;
    let channels: Vec<(String, String)> =
        sqlx::query_as("SELECT id, name FROM channels ORDER BY position")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    tokio::fs::remove_file(&config.seed_path).await.unwrap();
    let reopened = Database::open(&config).await.unwrap();
    assert_eq!(db.server_id, reopened.server_id);
    let reopened_channels: Vec<(String, String)> =
        sqlx::query_as("SELECT id, name FROM channels ORDER BY position")
            .fetch_all(&reopened.pool)
            .await
            .unwrap();
    assert_eq!(channels, reopened_channels);

    let fresh = Config {
        db_path: config.db_path.with_file_name("fresh.sqlite3"),
        ..config
    };
    tokio::fs::write(&fresh.seed_path, format!("{SEED}\n{SEED}"))
        .await
        .unwrap();
    assert!(Database::open(&fresh).await.is_err());
    tokio::fs::write(&fresh.seed_path, SEED).await.unwrap();
    let repaired = Database::open(&fresh).await.unwrap();
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM channels")
        .fetch_one(&repaired.pool)
        .await
        .unwrap();
    assert_eq!(count, channels.len() as i64);
}

#[tokio::test]
async fn concurrent_redeem_consumes_only_one_use_and_reuses_the_existing_identity() {
    let (_dir, _config, db) = fixture().await;
    let code = auth::issue_code(&db.pool, InviteFor::Registration { uses: 1 }, 5)
        .await
        .unwrap();
    let (a, b) = tokio::join!(
        auth::redeem(&db.pool, registration(&code)),
        auth::redeem(&db.pool, registration(&code)),
    );
    let session = match (a, b) {
        (Ok(session), Err(RedeemError::InvalidCode))
        | (Err(RedeemError::InvalidCode), Ok(session)) => session,
        _ => panic!("exactly one transaction must redeem the last use"),
    };
    let user = auth::session_user(&db.pool, &session.token)
        .await
        .unwrap()
        .unwrap();
    let login = auth::issue_code(&db.pool, InviteFor::DeviceLogin { user_id: user.id }, 5)
        .await
        .unwrap();
    assert!(matches!(
        auth::redeem(&db.pool, registration(&login)).await,
        Err(RedeemError::InvalidCode)
    ));
    let restored = auth::redeem(
        &db.pool,
        RedeemRequest::DeviceLogin {
            code: login.clone(),
        },
    )
    .await
    .unwrap();
    assert!(matches!(
        auth::redeem(&db.pool, RedeemRequest::DeviceLogin { code: login }).await,
        Err(RedeemError::InvalidCode)
    ));
    assert_eq!(
        auth::session_user(&db.pool, &restored.token)
            .await
            .unwrap()
            .unwrap()
            .id,
        user.id
    );
    assert_eq!(auth::users(&db.pool).await.unwrap().len(), 1);
    for session in auth::sessions(&db.pool, user.id).await.unwrap() {
        assert!(
            auth::revoke_session(&db.pool, Uuid::parse_str(&session.id).unwrap())
                .await
                .unwrap()
        );
    }
    assert!(
        auth::session_user(&db.pool, &restored.token)
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn expired_codes_and_failed_session_inserts_leave_no_user_or_consumed_use() {
    let (_dir, _config, db) = fixture().await;
    let expired = auth::issue_code(&db.pool, InviteFor::Registration { uses: 1 }, 5)
        .await
        .unwrap();
    sqlx::query("UPDATE invite_codes SET created_at = 0, expires_at = 1")
        .execute(&db.pool)
        .await
        .unwrap();
    assert!(matches!(
        auth::redeem(&db.pool, registration(&expired)).await,
        Err(RedeemError::InvalidCode)
    ));

    let code = auth::issue_code(&db.pool, InviteFor::Registration { uses: 1 }, 5)
        .await
        .unwrap();
    sqlx::query("CREATE TRIGGER reject_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'fixture'); END")
        .execute(&db.pool).await.unwrap();
    assert!(matches!(
        auth::redeem(&db.pool, registration(&code)).await,
        Err(RedeemError::Internal(_))
    ));
    assert!(auth::users(&db.pool).await.unwrap().is_empty());
    sqlx::query("DROP TRIGGER reject_session")
        .execute(&db.pool)
        .await
        .unwrap();
    let grant = auth::redeem(&db.pool, registration(&code)).await.unwrap();
    sqlx::query("UPDATE sessions SET created_at = 0, expires_at = 1")
        .execute(&db.pool)
        .await
        .unwrap();
    assert!(
        auth::session_user(&db.pool, &grant.token)
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn https_edge_contract_checks_origin_peer_and_client_rate_bucket() {
    let (_dir, config, db) = fixture().await;
    let code = auth::issue_code(&db.pool, InviteFor::Registration { uses: 1 }, 5)
        .await
        .unwrap();
    let expected_id = db.server_id;
    let app = http::router(db, &config).await.unwrap();
    let probe = send(
        &app,
        Request::get("/api/v1/server").body(Body::empty()).unwrap(),
        PROXY,
    )
    .await;
    assert_eq!(probe.status(), StatusCode::OK);
    assert_eq!(json_body::<ServerInfo>(probe).await.server_id, expected_id);
    let preflight = send(
        &app,
        Request::builder()
            .method("OPTIONS")
            .uri("/api/v1/bootstrap")
            .header("Origin", ORIGIN)
            .header("Access-Control-Request-Method", "GET")
            .header("Access-Control-Request-Headers", "authorization")
            .body(Body::empty())
            .unwrap(),
        PROXY,
    )
    .await;
    assert_eq!(preflight.headers()["access-control-allow-origin"], ORIGIN);
    let body = json!({"code": code, "purpose": "registration", "nickname": "lena", "display_name": "Лена"});
    let denied = send(
        &app,
        redeem_request("null", Some("100.64.0.1"), body.clone()),
        PROXY,
    )
    .await;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    let bypass = send(
        &app,
        redeem_request(ORIGIN, Some("100.64.0.1"), body.clone()),
        "172.30.77.3:40000",
    )
    .await;
    assert_eq!(bypass.status(), StatusCode::SERVICE_UNAVAILABLE);
    let mut forwarded = redeem_request(ORIGIN, None, body.clone());
    forwarded
        .headers_mut()
        .insert("x-forwarded-for", "100.64.0.1".parse().unwrap());
    assert_eq!(
        send(&app, forwarded, PROXY).await.status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    let mut duplicate = redeem_request(ORIGIN, Some("100.64.0.1"), body.clone());
    duplicate
        .headers_mut()
        .append("x-real-ip", "100.64.0.2".parse().unwrap());
    assert_eq!(
        send(&app, duplicate, PROXY).await.status(),
        StatusCode::SERVICE_UNAVAILABLE
    );

    for _ in 0..2 {
        let response = send(
            &app,
            redeem_request(
                ORIGIN,
                Some("100.64.0.1"),
                json!({
                    "code": "invalid", "purpose": "device_login"
                }),
            ),
            PROXY,
        )
        .await;
        assert_eq!(
            json_body::<ApiError>(response).await.code,
            ErrorCode::CodeInvalid
        );
    }
    let limited = send(
        &app,
        redeem_request(ORIGIN, Some("100.64.0.1"), body.clone()),
        PROXY,
    )
    .await;
    assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(limited.headers().contains_key("Retry-After"));
    let grant = json_body::<SessionGrant>(
        send(
            &app,
            redeem_request(ORIGIN, Some("100.64.0.2"), body),
            PROXY,
        )
        .await,
    )
    .await;
    let authenticated = |method, route| {
        Request::builder()
            .method(method)
            .uri(route)
            .header("Origin", ORIGIN)
            .header("Authorization", format!("Bearer {}", grant.token))
            .body(Body::empty())
            .unwrap()
    };
    let bootstrap = send(&app, authenticated("GET", "/api/v1/bootstrap"), PROXY).await;
    assert_eq!(json_body::<Bootstrap>(bootstrap).await.channels.len(), 2);
    let logout = send(&app, authenticated("POST", "/api/v1/auth/logout"), PROXY).await;
    assert_eq!(logout.status(), StatusCode::NO_CONTENT);
    let stale = send(&app, authenticated("GET", "/api/v1/bootstrap"), PROXY).await;
    assert_eq!(stale.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn redeem_and_profile_enforce_auth_rate_limit_and_invite_check_before_decoding() {
    let (_dir, config, db) = fixture().await;
    let app = http::router(db, &config).await.unwrap();

    // Unauthenticated POST /api/v1/profile with malformed JSON must fail with 401 before body parsing.
    let unauth_profile = send(
        &app,
        Request::post("/api/v1/profile")
            .header("Origin", ORIGIN)
            .header("Content-Type", "application/json")
            .body(Body::from("{not-valid-json"))
            .unwrap(),
        PROXY,
    )
    .await;
    assert_eq!(unauth_profile.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        json_body::<ApiError>(unauth_profile).await.code,
        ErrorCode::SessionInvalid
    );

    // Missing verified X-Real-IP on /api/v1/auth/redeem with malformed JSON must fail with 503 before parsing.
    let no_ip_redeem = send(
        &app,
        Request::post("/api/v1/auth/redeem")
            .header("Origin", ORIGIN)
            .header("Content-Type", "application/json")
            .body(Body::from("{not-valid-json"))
            .unwrap(),
        PROXY,
    )
    .await;
    assert_eq!(no_ip_redeem.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        json_body::<ApiError>(no_ip_redeem).await.code,
        ErrorCode::Unavailable
    );

    // Non-existent 43-char base64url code with corrupt avatar must fail with CODE_INVALID before Avatar::decode.
    let dummy_code = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    assert_eq!(dummy_code.len(), 43);
    let bad_code = send(
        &app,
        redeem_request(
            ORIGIN,
            Some("100.64.9.1"),
            json!({
                "purpose": "registration",
                "code": dummy_code,
                "nickname": "attacker",
                "avatar_png": STANDARD.encode(b"corrupt-not-an-image"),
            }),
        ),
        PROXY,
    )
    .await;
    assert_eq!(bad_code.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        json_body::<ApiError>(bad_code).await.code,
        ErrorCode::CodeInvalid
    );

    // Exhaust the 2-attempt limit for 100.64.9.1, then malformed JSON must fail with 429 before body parsing.
    let second_bad = send(
        &app,
        redeem_request(
            ORIGIN,
            Some("100.64.9.1"),
            json!({ "purpose": "device_login", "code": dummy_code }),
        ),
        PROXY,
    )
    .await;
    assert_eq!(second_bad.status(), StatusCode::BAD_REQUEST);
    let limited_malformed = send(
        &app,
        Request::post("/api/v1/auth/redeem")
            .header("Origin", ORIGIN)
            .header("X-Real-IP", "100.64.9.1")
            .header("Content-Type", "application/json")
            .body(Body::from("{not-valid-json"))
            .unwrap(),
        PROXY,
    )
    .await;
    assert_eq!(limited_malformed.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        json_body::<ApiError>(limited_malformed).await.code,
        ErrorCode::RateLimited
    );
}
