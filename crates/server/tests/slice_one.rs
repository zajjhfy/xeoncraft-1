use axum::{
    Router,
    body::{Body, to_bytes},
    extract::ConnectInfo,
    http::{Request, StatusCode},
    response::Response,
};
use protocol::{
    ApiError, ErrorCode, ServerInfo,
    auth::{RedeemRequest, SessionGrant},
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
        display_name: "Лена".into(),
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
    let app = http::router(db, &config);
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
    let body = json!({"code": code, "purpose": "registration", "display_name": "Лена"});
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
