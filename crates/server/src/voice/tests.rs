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
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use hmac::{Hmac, Mac};
use protocol::auth::RedeemRequest;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU8, Ordering},
};
use tempfile::TempDir;
use tower::ServiceExt;

const KEY: &str = "test-api-key";
const SECRET: &str = "voice-roomservice-test-secret-0000";

fn signed_webhook(body: &str) -> String {
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let claims = URL_SAFE_NO_PAD.encode(
        json!({
            "iss": KEY,
            "exp": now_ms() / 1000 + 60,
            "sha256": STANDARD.encode(Sha256::digest(body.as_bytes())),
        })
        .to_string(),
    );
    let input = format!("{header}.{claims}");
    let mut mac = Hmac::<Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
    mac.update(input.as_bytes());
    format!(
        "{input}.{}",
        URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
    )
}

#[tokio::test]
async fn signed_livekit_webhooks_refresh_voice_presence_before_the_next_poll() {
    let directory = TempDir::new().unwrap();
    let (config, database) = database(&directory).await;
    let pool = database.pool.clone();
    let (_, session, user) = user(&pool).await;
    let channel = channels::list(&pool)
        .await
        .unwrap()
        .into_iter()
        .find(|row| row.kind == ChannelKind::Voice)
        .unwrap()
        .id;
    let service = Arc::new(DynamicRoomService {
        channel,
        participants: Mutex::new(Vec::new()),
    });
    let fake = Router::new()
        .route(
            "/twirp/livekit.RoomService/{method}",
            post(dynamic_room_service),
        )
        .with_state(service.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let listener = tokio::spawn(async { axum::serve(listener, fake).await.unwrap() });
    let voice = Voice::new(&url, KEY.into(), SECRET.into()).unwrap();
    let app = http::router_with_voice(database, &config, voice.clone())
        .await
        .unwrap();
    let mut snapshots = voice.observe(pool);
    timeout(POLL_TIMEOUT, snapshots.changed())
        .await
        .unwrap()
        .unwrap();
    assert!(
        snapshots.borrow_and_update().rooms[0]
            .participants
            .is_empty()
    );

    let send = |body: &'static str, token: String| {
        app.clone().oneshot(
            Request::builder()
                .method("POST")
                .uri("/internal/livekit/webhook")
                .header("authorization", token)
                .header("content-type", "application/webhook+json")
                .body(Body::from(body))
                .unwrap(),
        )
    };
    let join = r#"{"event":"participant_joined"}"#;
    let leave = r#"{"event":"participant_left"}"#;
    *service.participants.lock().unwrap() = vec![json!({"identity": session, "state": "ACTIVE"})];
    assert_eq!(
        send(join, signed_webhook(leave)).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        send(join, signed_webhook(join)).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    timeout(Duration::from_secs(1), snapshots.changed())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        snapshots.borrow_and_update().rooms[0].participants[0].user,
        user
    );

    service.participants.lock().unwrap().clear();
    assert_eq!(
        send(leave, signed_webhook(leave)).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    timeout(Duration::from_secs(1), snapshots.changed())
        .await
        .unwrap()
        .unwrap();
    assert!(
        snapshots.borrow_and_update().rooms[0]
            .participants
            .is_empty()
    );
    listener.abort();
}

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
            "canPublishSources": ["microphone", "screen_share", "screen_share_audio"],
            "canPublishData": false, "canUpdateOwnMetadata": false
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
    deafened: AtomicBool,
    removed: Mutex<Vec<(Uuid, String)>>,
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
            let first_deafened = service.deafened.load(Ordering::Relaxed);
            let scenario = service.scenario.load(Ordering::Relaxed);
            let both_muted = scenario == 3;
            let first_tracks = if scenario == 3 {
                json!([
                    {"source": "MICROPHONE", "muted": true},
                    {"source": "SCREEN_SHARE", "muted": false}
                ])
            } else {
                json!([
                    {"source": "MICROPHONE", "muted": true},
                    {"source": "SCREEN_SHARE", "muted": true}
                ])
            };
            if matches!(scenario, 4 | 5) {
                let mut participants = vec![json!({
                    "identity": screen_identity(service.sessions[0]), "state": "ACTIVE",
                    "tracks": [{"source": "SCREEN_SHARE", "muted": false}]
                })];
                if scenario == 4 {
                    // Send the screen first to exercise order-independent grouping.
                    participants.push(json!({
                        "identity": service.sessions[0], "state": "ACTIVE",
                        "tracks": [{"source": "MICROPHONE", "muted": true}],
                        "attributes": {"xeoncraft.deafened": "true"}
                    }));
                }
                return Json(json!({"participants": participants})).into_response();
            }
            Json(json!({"participants": [
                {"identity": service.sessions[0], "state": "ACTIVE",
                    "tracks": first_tracks,
                    "attributes": {"xeoncraft.deafened": first_deafened.to_string()}},
                {"identity": service.sessions[1], "state": "ACTIVE",
                    "tracks": [{"source": "MICROPHONE", "muted": both_muted}],
                    "attributes": {"xeoncraft.deafened": both_muted.to_string()}},
                {"identity": Uuid::nil(), "state": "ACTIVE"},
                {"identity": "outside-application", "state": "ACTIVE"}
            ]}))
            .into_response()
        }
        "UpdateParticipant" => {
            assert_eq!(
                claims["video"],
                json!({"room": service.channel, "roomAdmin": true})
            );
            assert_eq!(body["room"], json!(service.channel));
            assert_eq!(body["identity"], json!(service.sessions[0]));
            let value = body["attributes"]["xeoncraft.deafened"].as_str().unwrap();
            assert!(value == "true" || value.is_empty());
            service.deafened.store(value == "true", Ordering::Relaxed);
            Json(json!({})).into_response()
        }
        "RemoveParticipant" => {
            assert_eq!(
                claims["video"],
                json!({"room": service.channel, "roomAdmin": true})
            );
            let room: Uuid = serde_json::from_value(body["room"].clone()).unwrap();
            let identity = body["identity"].as_str().unwrap().to_owned();
            service.removed.lock().unwrap().push((room, identity));
            Json(json!({})).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tokio::test]
async fn presence_deduplicates_user_sessions_and_recovers_the_complete_snapshot_after_failure() {
    let directory = TempDir::new().unwrap();
    let (config, database) = database(&directory).await;
    let pool = database.pool.clone();
    let (first_token, session, user) = user(&pool).await;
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
        deafened: AtomicBool::new(false),
        removed: Mutex::default(),
    });
    let fake = Router::new()
        .route("/twirp/livekit.RoomService/{method}", post(room_service))
        .with_state(service.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let listener = tokio::spawn(async { axum::serve(listener, fake).await.unwrap() });
    let voice = Voice::new(&url, KEY.into(), SECRET.into()).unwrap();
    let app = http::router_with_voice(database, &config, voice.clone())
        .await
        .unwrap();
    let mut snapshots = voice.observe(pool.clone());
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
            participants: vec![VoiceParticipant {
                user,
                microphone_muted: false,
                deafened: false,
                screen_sharing: false,
                screen_share: None,
            }]
        }]
    );
    let set_deafened = |token: &str, body: Value| {
        app.clone().oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/v1/channels/{channel}/voice-deafen"))
                .header("origin", "https://tauri.localhost")
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
    };
    assert_eq!(
        set_deafened("invalid", json!({"deafened": true}))
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        set_deafened(&first_token, json!({"deafened": true, "identity": second}))
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        set_deafened(&first_token, json!({"deafened": true}))
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(voice.snapshot(&pool).await.unwrap().rooms, first.rooms);
    service.scenario.store(3, Ordering::Relaxed);
    timeout(Duration::from_secs(8), snapshots.changed())
        .await
        .unwrap()
        .unwrap();
    let muted = snapshots.borrow_and_update().clone();
    assert!(muted.rooms[0].participants[0].microphone_muted);
    assert!(muted.rooms[0].participants[0].deafened);
    assert!(muted.rooms[0].participants[0].screen_sharing);
    assert_eq!(
        set_deafened(&first_token, json!({"deafened": false}))
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    timeout(Duration::from_secs(8), snapshots.changed())
        .await
        .unwrap()
        .unwrap();
    let cleared = snapshots.borrow_and_update().clone();
    assert!(cleared.rooms[0].participants[0].microphone_muted);
    assert!(!cleared.rooms[0].participants[0].deafened);
    service.scenario.store(1, Ordering::Relaxed);
    timeout(Duration::from_secs(8), snapshots.changed())
        .await
        .unwrap()
        .unwrap();
    let stale = snapshots.borrow_and_update().clone();
    assert!(stale.stale);
    assert_eq!(stale.rooms, cleared.rooms);
    assert_eq!(stale.observed_at, cleared.observed_at);
    service.scenario.store(2, Ordering::Relaxed);
    timeout(Duration::from_secs(8), snapshots.changed())
        .await
        .unwrap()
        .unwrap();
    let recovered = snapshots.borrow_and_update().clone();
    assert!(!recovered.stale);
    assert_ne!(recovered.observed_at, cleared.observed_at);
    assert_eq!(
        recovered.rooms,
        vec![VoiceRoom {
            channel_id: channel,
            participants: vec![]
        }]
    );
    listener.abort();
}

#[tokio::test]
async fn revoked_expired_and_logged_out_sessions_are_omitted_and_removed_from_livekit() {
    let directory = TempDir::new().unwrap();
    let (config, database) = database(&directory).await;
    let pool = database.pool.clone();
    let read_pool = database.read_pool.clone();
    let (first_token, first_session, account) = user(&pool).await;
    let code = auth::issue_code(
        &pool,
        auth::InviteFor::DeviceLogin {
            user_id: account.id,
        },
        5,
    )
    .await
    .unwrap();
    let second_token = auth::redeem(&pool, RedeemRequest::DeviceLogin { code })
        .await
        .unwrap()
        .token;
    let (second_session, _) = auth::active_session(&pool, &second_token)
        .await
        .unwrap()
        .unwrap();
    let channel = channels::list(&pool)
        .await
        .unwrap()
        .into_iter()
        .find(|row| row.kind == ChannelKind::Voice)
        .unwrap()
        .id;
    let service = Arc::new(FakeRoomService {
        channel,
        sessions: [first_session, second_session],
        scenario: AtomicU8::new(0),
        deafened: AtomicBool::new(false),
        removed: Mutex::default(),
    });
    let fake = Router::new()
        .route("/twirp/livekit.RoomService/{method}", post(room_service))
        .with_state(service.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let listener = tokio::spawn(async { axum::serve(listener, fake).await.unwrap() });
    let voice = Voice::new(&url, KEY.into(), SECRET.into()).unwrap();
    let app = http::router_with_voice(database, &config, voice.clone())
        .await
        .unwrap();

    // Revoke second session via admin helper: snapshot omits it and triggers RemoveParticipant.
    assert!(auth::revoke_session(&pool, second_session).await.unwrap());
    let snapshot = voice.snapshot(&read_pool).await.unwrap();
    assert_eq!(snapshot.rooms[0].participants.len(), 1);
    assert_eq!(snapshot.rooms[0].participants[0].user.id, account.id);
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if service
                .removed
                .lock()
                .unwrap()
                .contains(&(channel, second_session.to_string()))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("revoked session should be evicted via RemoveParticipant");

    // Expire first session directly in DB: snapshot becomes empty and triggers RemoveParticipant.
    service.removed.lock().unwrap().clear();
    sqlx::query("UPDATE sessions SET created_at = 0, expires_at = 1 WHERE id = ?")
        .bind(first_session.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let after_expiry = voice.snapshot(&read_pool).await.unwrap();
    assert!(after_expiry.rooms[0].participants.is_empty());
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if service
                .removed
                .lock()
                .unwrap()
                .contains(&(channel, first_session.to_string()))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("expired session should be evicted via RemoveParticipant");

    // Restore first session and verify POST /api/v1/auth/logout triggers immediate eviction.
    service.removed.lock().unwrap().clear();
    sqlx::query("UPDATE sessions SET expires_at = ? WHERE id = ?")
        .bind(now_ms() + 60_000)
        .bind(first_session.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let logout_response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/auth/logout")
                .header("origin", "https://tauri.localhost")
                .header("authorization", format!("Bearer {first_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(logout_response.status(), StatusCode::NO_CONTENT);
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let both_removed = {
                let removed = service.removed.lock().unwrap();
                removed.contains(&(channel, first_session.to_string()))
                    && removed.contains(&(channel, screen_identity(first_session)))
            };
            if both_removed {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("logout should trigger immediate RemoveParticipant");

    listener.abort();
}

#[tokio::test]
async fn native_screen_share_requires_voice_and_keeps_one_muted_participant() {
    let directory = TempDir::new().unwrap();
    let (config, database) = database(&directory).await;
    let (token, session, user) = user(&database.pool).await;
    let channel = channels::list(&database.pool)
        .await
        .unwrap()
        .into_iter()
        .find(|row| row.kind == ChannelKind::Voice)
        .unwrap()
        .id;
    let service = Arc::new(FakeRoomService {
        channel,
        sessions: [session, Uuid::nil()],
        scenario: AtomicU8::new(4),
        deafened: AtomicBool::new(true),
        removed: Mutex::default(),
    });
    let fake = Router::new()
        .route("/twirp/livekit.RoomService/{method}", post(room_service))
        .with_state(service.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let listener = tokio::spawn(async { axum::serve(listener, fake).await.unwrap() });
    let voice = Voice::new(&url, KEY.into(), SECRET.into()).unwrap();
    let pool = database.read_pool.clone();
    let app = http::router_with_voice(database, &config, voice.clone())
        .await
        .unwrap();
    let request = || {
        app.clone().oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/v1/channels/{channel}/screen-share-token"))
                .header("origin", "https://tauri.localhost")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
    };

    let response = request().await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let grant: VoiceToken =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    let claims = verified(&grant.token);
    assert_eq!(claims["sub"], screen_identity(session));
    assert_eq!(claims["metadata"], user.id.to_string());
    assert_eq!(
        claims["video"],
        json!({
            "room": channel, "roomJoin": true, "canSubscribe": false, "canPublish": true,
            "canPublishSources": ["screen_share", "screen_share_audio"],
            "canPublishData": false, "canUpdateOwnMetadata": false
        })
    );
    let snapshot = voice.snapshot(&pool).await.unwrap();
    assert_eq!(
        snapshot.rooms[0].participants,
        vec![VoiceParticipant {
            user: user.clone(),
            microphone_muted: true,
            deafened: true,
            screen_sharing: true,
            screen_share: Some(protocol::voice::VoiceScreenShare {
                title: None,
                quality: None,
                has_audio: false,
                preview_version: 0,
                viewer_ids: vec![],
            }),
        }]
    );

    service.scenario.store(5, Ordering::Relaxed);
    assert_eq!(request().await.unwrap().status(), StatusCode::CONFLICT);
    let mut orphaned_since = HashMap::new();
    let t0 = Instant::now();
    assert!(
        voice
            .snapshot_at(&pool, &mut orphaned_since, t0)
            .await
            .unwrap()
            .rooms[0]
            .participants
            .is_empty()
    );
    assert!(orphaned_since.contains_key(&(channel, session)));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        !service
            .removed
            .lock()
            .unwrap()
            .contains(&(channel, screen_identity(session))),
        "valid session screen publisher must stay during grace period"
    );

    // Still within grace period at t0 + 6s.
    voice
        .snapshot_at(&pool, &mut orphaned_since, t0 + Duration::from_secs(6))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        !service
            .removed
            .lock()
            .unwrap()
            .contains(&(channel, screen_identity(session))),
        "valid session screen publisher must stay before grace period expires"
    );

    // Main voice session returns at t0 + 8s: grace timer resets and participant stays sharing.
    service.scenario.store(4, Ordering::Relaxed);
    let reconnected = voice
        .snapshot_at(&pool, &mut orphaned_since, t0 + Duration::from_secs(8))
        .await
        .unwrap();
    assert!(orphaned_since.is_empty());
    assert_eq!(
        reconnected.rooms[0].participants,
        vec![VoiceParticipant {
            user: user.clone(),
            microphone_muted: true,
            deafened: true,
            screen_sharing: true,
            screen_share: Some(protocol::voice::VoiceScreenShare {
                title: None,
                quality: None,
                has_audio: false,
                preview_version: 0,
                viewer_ids: vec![],
            }),
        }]
    );

    // Voice drops again: fresh grace window starts at t0 + 9s.
    service.scenario.store(5, Ordering::Relaxed);
    voice
        .snapshot_at(&pool, &mut orphaned_since, t0 + Duration::from_secs(9))
        .await
        .unwrap();
    voice
        .snapshot_at(&pool, &mut orphaned_since, t0 + Duration::from_secs(20))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        !service
            .removed
            .lock()
            .unwrap()
            .contains(&(channel, screen_identity(session))),
        "reconnected session must get a fresh grace window"
    );

    // After full grace period elapses, orphaned screen publisher is evicted.
    voice
        .snapshot_at(
            &pool,
            &mut orphaned_since,
            t0 + Duration::from_secs(9) + ORPHANED_SCREEN_GRACE,
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if service
                .removed
                .lock()
                .unwrap()
                .contains(&(channel, screen_identity(session)))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("screen publisher must leave after grace period expires");
    listener.abort();
}

#[tokio::test]
async fn revoked_and_expired_orphaned_screen_publishers_evict_immediately() {
    let directory = TempDir::new().unwrap();
    let (_config, database) = database(&directory).await;
    let pool = database.pool.clone();
    let read_pool = database.read_pool.clone();
    let (_token, session, _user) = user(&pool).await;
    let channel = channels::list(&pool)
        .await
        .unwrap()
        .into_iter()
        .find(|row| row.kind == ChannelKind::Voice)
        .unwrap()
        .id;
    let service = Arc::new(FakeRoomService {
        channel,
        sessions: [session, Uuid::nil()],
        scenario: AtomicU8::new(5),
        deafened: AtomicBool::new(false),
        removed: Mutex::default(),
    });
    let fake = Router::new()
        .route("/twirp/livekit.RoomService/{method}", post(room_service))
        .with_state(service.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let listener = tokio::spawn(async { axum::serve(listener, fake).await.unwrap() });
    let voice = Voice::new(&url, KEY.into(), SECRET.into()).unwrap();

    // Valid orphaned screen enters grace period without eviction.
    let mut orphaned_since = HashMap::new();
    let t0 = Instant::now();
    voice
        .snapshot_at(&read_pool, &mut orphaned_since, t0)
        .await
        .unwrap();
    assert!(orphaned_since.contains_key(&(channel, session)));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(service.removed.lock().unwrap().is_empty());

    // Revoking the session in SQLite must evict screen:<session> on the very next tick (0s grace).
    assert!(auth::revoke_session(&pool, session).await.unwrap());
    voice
        .snapshot_at(&read_pool, &mut orphaned_since, t0 + Duration::from_secs(1))
        .await
        .unwrap();
    assert!(!orphaned_since.contains_key(&(channel, session)));
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if service
                .removed
                .lock()
                .unwrap()
                .contains(&(channel, screen_identity(session)))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("revoked session screen publisher must be evicted immediately");

    // Restore session and expire it: fresh map must also evict on the first tick (0s grace).
    service.removed.lock().unwrap().clear();
    sqlx::query(
        "UPDATE sessions SET revoked_at = NULL, created_at = 0, expires_at = 1 WHERE id = ?",
    )
    .bind(session.to_string())
    .execute(&pool)
    .await
    .unwrap();
    let mut fresh_orphans = HashMap::new();
    voice
        .snapshot_at(&read_pool, &mut fresh_orphans, t0)
        .await
        .unwrap();
    assert!(fresh_orphans.is_empty());
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if service
                .removed
                .lock()
                .unwrap()
                .contains(&(channel, screen_identity(session)))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("expired session screen publisher must be evicted immediately");
    listener.abort();
}

fn encode_test_jpeg(width: u32, height: u32) -> Vec<u8> {
    let img = image::RgbImage::from_pixel(width, height, image::Rgb([120, 180, 90]));
    let mut out = Vec::new();
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 75);
    encoder.encode_image(&img).unwrap();
    out
}

fn encode_test_webp(width: u32, height: u32) -> Vec<u8> {
    let img = image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
        width,
        height,
        image::Rgb([80, 140, 210]),
    ));
    let mut out = Vec::new();
    img.write_to(
        &mut std::io::Cursor::new(&mut out),
        image::ImageFormat::WebP,
    )
    .unwrap();
    out
}

async fn user_named(pool: &SqlitePool, nickname: &str) -> (String, Uuid, protocol::auth::User) {
    let code = auth::issue_code(pool, auth::InviteFor::Registration { uses: 1 }, 5)
        .await
        .unwrap();
    let token = auth::redeem(
        pool,
        RedeemRequest::Registration {
            code,
            nickname: nickname.into(),
            display_name: Some(nickname.into()),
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

#[derive(Default)]
struct DynamicRoomService {
    channel: Uuid,
    participants: Mutex<Vec<Value>>,
}

async fn dynamic_room_service(
    State(service): State<Arc<DynamicRoomService>>,
    Path(method): Path<String>,
    Json(_body): Json<Value>,
) -> impl IntoResponse {
    match method.as_str() {
        "ListRooms" => Json(json!({"rooms": [{"name": service.channel}]})).into_response(),
        "ListParticipants" => {
            let participants = service.participants.lock().unwrap().clone();
            Json(json!({"participants": participants})).into_response()
        }
        "RemoveParticipant" | "DeleteRoom" => Json(json!({})).into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tokio::test]
async fn screen_share_meta_preview_validation_access_and_cleanup() {
    let directory = TempDir::new().unwrap();
    let (config, database) = database(&directory).await;
    let pool = database.pool.clone();
    let (streamer_token, streamer_session, streamer) = user_named(&pool, "streamer").await;
    let (viewer_token, viewer_session, viewer) = user_named(&pool, "viewer").await;
    let code = auth::issue_code(
        &pool,
        auth::InviteFor::DeviceLogin { user_id: viewer.id },
        5,
    )
    .await
    .unwrap();
    let viewer2_token = auth::redeem(&pool, RedeemRequest::DeviceLogin { code })
        .await
        .unwrap()
        .token;
    let (viewer2_session, _) = auth::active_session(&pool, &viewer2_token)
        .await
        .unwrap()
        .unwrap();
    let (outsider_token, _outsider_session, _outsider) = user_named(&pool, "outsider").await;

    let all_channels = channels::list(&pool).await.unwrap();
    let text_channel = all_channels
        .iter()
        .find(|row| row.kind == ChannelKind::Text)
        .unwrap()
        .id;
    let channel = all_channels
        .iter()
        .find(|row| row.kind == ChannelKind::Voice)
        .unwrap()
        .id;

    let service = Arc::new(DynamicRoomService {
        channel,
        participants: Mutex::new(vec![
            json!({
                "identity": streamer_session, "state": "ACTIVE",
                "tracks": [{"source": "SCREEN_SHARE", "muted": false}, {"source": "SCREEN_SHARE_AUDIO", "muted": false}]
            }),
            json!({
                "identity": viewer_session, "state": "ACTIVE",
                "tracks": [{"source": "MICROPHONE", "muted": false}]
            }),
            json!({
                "identity": viewer2_session, "state": "ACTIVE",
                "tracks": [{"source": "MICROPHONE", "muted": false}]
            }),
        ]),
    });
    let fake = Router::new()
        .route(
            "/twirp/livekit.RoomService/{method}",
            post(dynamic_room_service),
        )
        .with_state(service.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let listener = tokio::spawn(async { axum::serve(listener, fake).await.unwrap() });
    let voice = Voice::new(&url, KEY.into(), SECRET.into()).unwrap();
    let app = http::router_with_voice(database, &config, voice.clone())
        .await
        .unwrap();
    let mut snapshots = voice.observe(pool.clone());
    timeout(Duration::from_secs(5), snapshots.changed())
        .await
        .unwrap()
        .unwrap();
    let _ = snapshots.borrow_and_update();

    // Missing preview returns 404 PREVIEW_NOT_FOUND.
    let missing = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!(
                    "/api/v1/channels/{channel}/screen-share/preview/{}",
                    streamer.id
                ))
                .header("origin", "https://tauri.localhost")
                .header("authorization", format!("Bearer {outsider_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    let err: protocol::ApiError =
        serde_json::from_slice(&to_bytes(missing.into_body(), 1024).await.unwrap()).unwrap();
    assert_eq!(err.code, protocol::ErrorCode::PreviewNotFound);

    // Auth / channel kind / membership checks for meta.
    let post_meta = |ch: Uuid, tok: &str, body: Value| {
        app.clone().oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/v1/channels/{ch}/screen-share/meta"))
                .header("origin", "https://tauri.localhost")
                .header("authorization", format!("Bearer {tok}"))
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
    };
    assert_eq!(
        post_meta(channel, "bad", json!({"has_audio": true}))
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        post_meta(text_channel, &streamer_token, json!({"has_audio": true}))
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        post_meta(channel, &outsider_token, json!({"has_audio": true}))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        post_meta(
            channel,
            &streamer_token,
            json!({"title": "bad\ntitle", "has_audio": true})
        )
        .await
        .unwrap()
        .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        post_meta(
            channel,
            &streamer_token,
            json!({"title": "a".repeat(121), "has_audio": true})
        )
        .await
        .unwrap()
        .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        post_meta(
            channel,
            &streamer_token,
            json!({"title": "VS Code", "quality": "1080p · 30 fps", "has_audio": true})
        )
        .await
        .unwrap()
        .status(),
        StatusCode::NO_CONTENT
    );

    // Immediate snapshot update without waiting 3s.
    timeout(Duration::from_millis(500), snapshots.changed())
        .await
        .expect("meta update should notify immediately")
        .unwrap();
    let snap = snapshots.borrow_and_update().clone();
    let st = snap.rooms[0]
        .participants
        .iter()
        .find(|p| p.user.id == streamer.id)
        .unwrap()
        .screen_share
        .clone()
        .unwrap();
    assert_eq!(st.title.as_deref(), Some("VS Code"));
    assert_eq!(st.quality.as_deref(), Some("1080p · 30 fps"));
    assert!(st.has_audio);
    assert_eq!(st.preview_version, 0);

    // Preview validation rejects invalid content type, mismatched magic bytes, >640px, and >96KiB.
    let post_preview = |tok: &str, ct: &str, bytes: Vec<u8>| {
        app.clone().oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/v1/channels/{channel}/screen-share/preview"))
                .header("origin", "https://tauri.localhost")
                .header("authorization", format!("Bearer {tok}"))
                .header("content-type", ct)
                .body(Body::from(bytes))
                .unwrap(),
        )
    };
    let jpeg = encode_test_jpeg(320, 180);
    let webp = encode_test_webp(320, 180);
    assert_eq!(
        post_preview(&streamer_token, "image/png", jpeg.clone())
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        post_preview(&streamer_token, "image/webp", jpeg.clone())
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        post_preview(&streamer_token, "image/jpeg", b"not-a-jpeg".to_vec())
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        post_preview(&streamer_token, "image/jpeg", encode_test_jpeg(800, 450))
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        post_preview(
            &streamer_token,
            "image/jpeg",
            vec![0xFF; protocol::voice::MAX_SCREEN_SHARE_PREVIEW_BYTES + 1]
        )
        .await
        .unwrap()
        .status(),
        StatusCode::BAD_REQUEST
    );

    // Valid JPEG upload increments preview_version and is readable by outsider not in channel.
    assert_eq!(
        post_preview(&streamer_token, "image/jpeg", jpeg.clone())
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    timeout(Duration::from_millis(500), snapshots.changed())
        .await
        .unwrap()
        .unwrap();
    let v1 = snapshots.borrow_and_update().rooms[0]
        .participants
        .iter()
        .find(|p| p.user.id == streamer.id)
        .unwrap()
        .screen_share
        .as_ref()
        .unwrap()
        .preview_version;
    assert_eq!(v1, 1);
    let fetched = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!(
                    "/api/v1/channels/{channel}/screen-share/preview/{}",
                    streamer.id
                ))
                .header("origin", "https://tauri.localhost")
                .header("authorization", format!("Bearer {outsider_token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(fetched.status(), StatusCode::OK);
    assert_eq!(fetched.headers()["content-type"], "image/jpeg");
    assert_eq!(fetched.headers()["x-content-type-options"], "nosniff");
    assert_eq!(fetched.headers()["cache-control"], "no-store");
    assert_eq!(
        to_bytes(fetched.into_body(), 128 * 1024)
            .await
            .unwrap()
            .as_ref(),
        jpeg.as_slice()
    );

    // Valid WebP upload increments preview_version to 2.
    assert_eq!(
        post_preview(&streamer_token, "image/webp", webp.clone())
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    timeout(Duration::from_millis(500), snapshots.changed())
        .await
        .unwrap()
        .unwrap();
    let v2 = snapshots.borrow_and_update().rooms[0]
        .participants
        .iter()
        .find(|p| p.user.id == streamer.id)
        .unwrap()
        .screen_share
        .as_ref()
        .unwrap()
        .preview_version;
    assert_eq!(v2, 2);

    // Watching: multi-session deduplication, streamer excluded, >64 rejected, instant snapshot.
    let post_watching = |tok: &str, ids: Vec<Uuid>| {
        app.clone().oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/v1/channels/{channel}/screen-share/watching"))
                .header("origin", "https://tauri.localhost")
                .header("authorization", format!("Bearer {tok}"))
                .header("content-type", "application/json")
                .body(Body::from(json!({"streamer_user_ids": ids}).to_string()))
                .unwrap(),
        )
    };
    assert_eq!(
        post_watching(&viewer_token, (0..65).map(|_| Uuid::new_v4()).collect())
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    // Streamer trying to watch themselves produces empty viewer_ids.
    assert_eq!(
        post_watching(&streamer_token, vec![streamer.id])
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        post_watching(&viewer_token, vec![streamer.id])
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        post_watching(&viewer2_token, vec![streamer.id])
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    timeout(Duration::from_millis(500), snapshots.changed())
        .await
        .unwrap()
        .unwrap();
    let viewers = snapshots.borrow_and_update().rooms[0]
        .participants
        .iter()
        .find(|p| p.user.id == streamer.id)
        .unwrap()
        .screen_share
        .as_ref()
        .unwrap()
        .viewer_ids
        .clone();
    assert_eq!(viewers, vec![viewer.id]);

    // Poll while stream is active so reconcile marks it as observed sharing.
    let active_snap = voice.snapshot(&pool).await.unwrap();
    assert!(
        active_snap.rooms[0]
            .participants
            .iter()
            .find(|p| p.user.id == streamer.id)
            .unwrap()
            .screen_sharing
    );

    // Stopping stream in LiveKit clears meta and preview on reconcile.
    *service.participants.lock().unwrap() = vec![
        json!({"identity": streamer_session, "state": "ACTIVE", "tracks": []}),
        json!({"identity": viewer_session, "state": "ACTIVE", "tracks": []}),
        json!({"identity": viewer2_session, "state": "ACTIVE", "tracks": []}),
    ];
    let after_stop = voice.snapshot(&pool).await.unwrap();
    let streamer_row = after_stop.rooms[0]
        .participants
        .iter()
        .find(|p| p.user.id == streamer.id)
        .unwrap();
    assert!(!streamer_row.screen_sharing);
    assert!(streamer_row.screen_share.is_none());
    assert!(voice.get_screen_preview(channel, streamer.id).is_none());

    // evict_session removes viewer watching entries immediately.
    voice.evict_session(pool.clone(), viewer_session);
    assert!(
        !voice
            .screen_state
            .build_screen_share(
                channel,
                streamer.id,
                &[streamer_session],
                false,
                &HashSet::from([(channel, viewer_session), (channel, viewer2_session)]),
            )
            .viewer_ids
            .is_empty()
    );
    voice.evict_session(pool.clone(), viewer2_session);
    assert!(
        voice
            .screen_state
            .build_screen_share(
                channel,
                streamer.id,
                &[streamer_session],
                false,
                &HashSet::from([(channel, viewer_session), (channel, viewer2_session)]),
            )
            .viewer_ids
            .is_empty()
    );

    // close_room removes everything for that channel.
    voice.screen_state.set_preview(
        channel,
        streamer_session,
        streamer.id,
        "image/jpeg",
        Bytes::from(jpeg),
        Instant::now(),
    );
    assert!(voice.get_screen_preview(channel, streamer.id).is_some());
    voice.close_room(channel);
    assert!(voice.get_screen_preview(channel, streamer.id).is_none());

    listener.abort();
}
