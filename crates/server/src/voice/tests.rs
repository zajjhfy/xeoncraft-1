use super::*;
use crate::{Database, config::Config, http};
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{Path, State},
    http::{HeaderMap, Request, StatusCode},
    response::IntoResponse,
    routing::post,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use protocol::auth::RedeemRequest;
use serde_json::{Value, json};
use sha2::Sha256;
use std::sync::{
    Arc,
    atomic::{AtomicU8, Ordering},
};
use tempfile::TempDir;
use tower::ServiceExt;

const KEY: &str = "test-api-key";
const SECRET: &str = "voice-roomservice-test-secret-0000";

fn verified(token: &str) -> Value {
    let (claims, signature) = token.rsplit_once('.').unwrap();
    let mut mac = Hmac::<Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
    mac.update(claims.as_bytes());
    mac.verify_slice(&URL_SAFE_NO_PAD.decode(signature).unwrap())
        .unwrap();
    let (header, claims) = claims.split_once('.').unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&URL_SAFE_NO_PAD.decode(header).unwrap()).unwrap(),
        json!({"alg": "HS256", "typ": "JWT"})
    );
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).unwrap()).unwrap()
}

async fn database(directory: &TempDir) -> (Config, Database) {
    let config = Config {
        db_path: directory.path().join("test.sqlite3"),
        seed_path: directory.path().join("channels.toml"),
        listen: "127.0.0.1:0".parse().unwrap(),
        trusted_caddy_ip: "127.0.0.1".parse().unwrap(),
        allowed_origins: vec!["https://tauri.localhost".parse().unwrap()],
        redeem_attempts: 10,
    };
    tokio::fs::write(
        &config.seed_path,
        include_str!("../../../../deploy/channels.toml"),
    )
    .await
    .unwrap();
    let database = Database::open(&config).await.unwrap();
    (config, database)
}

async fn user(pool: &SqlitePool) -> (String, Uuid, protocol::auth::User) {
    let code = auth::issue_code(pool, auth::InviteFor::Registration { uses: 1 }, 5)
        .await
        .unwrap();
    let token = auth::redeem(
        pool,
        RedeemRequest::Registration {
            code,
            nickname: "lena".into(),
            display_name: Some("Лена".into()),
            status: None,
            bio: None,
            avatar_png: None,
        },
    )
    .await
    .unwrap()
    .token;
    let (session, user) = auth::active_session(pool, &token).await.unwrap().unwrap();
    (token, session, user)
}

#[tokio::test]
async fn voice_token_for_an_active_session_grants_only_its_room_and_microphone_for_two_minutes() {
    let directory = TempDir::new().unwrap();
    let (config, database) = database(&directory).await;
    let pool = database.pool.clone();
    let (token, session, user) = user(&pool).await;
    let channels = channels::list(&pool).await.unwrap();
    let text = channels
        .iter()
        .find(|row| row.kind == ChannelKind::Text)
        .unwrap()
        .id;
    let voice = channels
        .iter()
        .find(|row| row.kind == ChannelKind::Voice)
        .unwrap()
        .id;
    let service = Voice::new("http://127.0.0.1:1", KEY.into(), SECRET.into()).unwrap();
    let app = http::router_with_voice(database, &config, service)
        .await
        .unwrap();
    let request = |channel, token: &str| {
        let req = Request::builder()
            .method("POST")
            .uri(format!("/api/v1/channels/{channel}/voice-token"))
            .header("origin", "https://tauri.localhost")
            .header("authorization", format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap();
        app.clone().oneshot(req)
    };
    assert_eq!(
        request(voice, "invalid").await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request(text, &token).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(Uuid::new_v4(), &token).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let response = request(voice, &token).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["cache-control"], "no-store");
    let grant: VoiceToken =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    let claims = verified(&grant.token);
    let expires = claims["exp"].as_i64().unwrap();
    let starts = claims["nbf"].as_i64().unwrap();
    assert_eq!(expires - starts, 120);
    assert!(starts <= now_ms() / 1000 && expires > now_ms() / 1000);
    assert_eq!(grant.expires_at, utc_iso(expires * 1000).unwrap());
    assert_eq!(claims["iss"], KEY);
    assert_eq!(claims["sub"], json!(session));
    assert_eq!(claims["metadata"], user.id.to_string());
    assert_eq!(claims["name"], user.display_name);
    assert_eq!(
        claims["video"],
        json!({
            "room": voice, "roomJoin": true, "canSubscribe": true, "canPublish": true,
            "canPublishSources": ["microphone"], "canPublishData": false, "canUpdateOwnMetadata": false
        })
    );
    assert!(auth::revoke_session(&pool, session).await.unwrap());
    assert_eq!(
        request(voice, &token).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn voice_token_works_for_an_admin_created_voice_channel() {
    let directory = TempDir::new().unwrap();
    let (config, database) = database(&directory).await;
    let pool = database.pool.clone();
    let (token, session, user) = user(&pool).await;
    assert!(
        auth::set_role(&pool, user.id, protocol::auth::Role::Admin)
            .await
            .unwrap()
    );
    let service = Voice::new("http://127.0.0.1:1", KEY.into(), SECRET.into()).unwrap();
    let app = http::router_with_voice(database, &config, service)
        .await
        .unwrap();

    let created_response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/channels")
                .header("origin", "https://tauri.localhost")
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({"name": "Игровая", "kind": "voice"}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(created_response.status(), StatusCode::CREATED);
    let created: protocol::channels::Channel =
        serde_json::from_slice(&to_bytes(created_response.into_body(), 4096).await.unwrap())
            .unwrap();
    assert_eq!(created.kind, ChannelKind::Voice);

    let token_response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/v1/channels/{}/voice-token", created.id))
                .header("origin", "https://tauri.localhost")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(token_response.status(), StatusCode::OK);
    let grant: VoiceToken =
        serde_json::from_slice(&to_bytes(token_response.into_body(), 4096).await.unwrap()).unwrap();
    let claims = verified(&grant.token);
    assert_eq!(claims["sub"], json!(session));
    assert_eq!(claims["video"]["room"], json!(created.id));

    let deleted_response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("DELETE")
                .uri(format!("/api/v1/channels/{}", created.id))
                .header("origin", "https://tauri.localhost")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(deleted_response.status(), StatusCode::NO_CONTENT);

    let after_delete = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/v1/channels/{}/voice-token", created.id))
                .header("origin", "https://tauri.localhost")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(after_delete.status(), StatusCode::NOT_FOUND);
}

struct FakeRoomService {
    channel: Uuid,
    sessions: [Uuid; 2],
    scenario: AtomicU8,
}

async fn room_service(
    State(service): State<Arc<FakeRoomService>>,
    Path(method): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let claims = verified(
        headers["authorization"]
            .to_str()
            .unwrap()
            .strip_prefix("Bearer ")
            .unwrap(),
    );
    assert_eq!(claims["iss"], KEY);
    match method.as_str() {
        "ListRooms" => {
            assert_eq!(claims["video"], json!({"roomList": true}));
            assert_eq!(body, json!({"names": [service.channel]}));
            let rooms = match service.scenario.load(Ordering::Relaxed) {
                2 => json!([]),
                _ => json!([{"name": service.channel}, {"name": Uuid::nil()}]),
            };
            Json(json!({"rooms": rooms})).into_response()
        }
        "ListParticipants" => {
            assert_eq!(
                claims["video"],
                json!({"room": service.channel, "roomAdmin": true})
            );
            assert_eq!(body, json!({"room": service.channel}));
            if service.scenario.load(Ordering::Relaxed) == 1 {
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            }
            Json(json!({"participants": [
                {"identity": service.sessions[0], "state": "ACTIVE"},
                {"identity": service.sessions[1], "state": "ACTIVE"},
                {"identity": Uuid::nil(), "state": "ACTIVE"},
                {"identity": "outside-application", "state": "ACTIVE"}
            ]}))
            .into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tokio::test]
async fn presence_deduplicates_user_sessions_and_recovers_the_complete_snapshot_after_failure() {
    let directory = TempDir::new().unwrap();
    let (_, database) = database(&directory).await;
    let pool = database.pool;
    let (_, session, user) = user(&pool).await;
    let code = auth::issue_code(&pool, auth::InviteFor::DeviceLogin { user_id: user.id }, 5)
        .await
        .unwrap();
    let token = auth::redeem(&pool, RedeemRequest::DeviceLogin { code })
        .await
        .unwrap()
        .token;
    let (second, _) = auth::active_session(&pool, &token).await.unwrap().unwrap();
    let channel = channels::list(&pool)
        .await
        .unwrap()
        .into_iter()
        .find(|row| row.kind == ChannelKind::Voice)
        .unwrap()
        .id;
    let service = Arc::new(FakeRoomService {
        channel,
        sessions: [session, second],
        scenario: AtomicU8::new(0),
    });
    let fake = Router::new()
        .route("/twirp/livekit.RoomService/{method}", post(room_service))
        .with_state(service.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let listener = tokio::spawn(async { axum::serve(listener, fake).await.unwrap() });
    let mut snapshots = Voice::new(&url, KEY.into(), SECRET.into())
        .unwrap()
        .observe(pool);
    assert_eq!(*snapshots.borrow(), VoiceSnapshot::unavailable());
    timeout(Duration::from_secs(8), snapshots.changed())
        .await
        .unwrap()
        .unwrap();
    let first = snapshots.borrow_and_update().clone();
    assert!(!first.stale);
    assert_eq!(
        first.rooms,
        vec![VoiceRoom {
            channel_id: channel,
            participants: vec![user]
        }]
    );
    service.scenario.store(1, Ordering::Relaxed);
    timeout(Duration::from_secs(8), snapshots.changed())
        .await
        .unwrap()
        .unwrap();
    let stale = snapshots.borrow_and_update().clone();
    assert!(stale.stale);
    assert_eq!(stale.rooms, first.rooms);
    assert_eq!(stale.observed_at, first.observed_at);
    service.scenario.store(2, Ordering::Relaxed);
    timeout(Duration::from_secs(8), snapshots.changed())
        .await
        .unwrap()
        .unwrap();
    let recovered = snapshots.borrow_and_update().clone();
    assert!(!recovered.stale);
    assert_ne!(recovered.observed_at, first.observed_at);
    assert_eq!(
        recovered.rooms,
        vec![VoiceRoom {
            channel_id: channel,
            participants: vec![]
        }]
    );
    listener.abort();
}
