use super::*;
use crate::{Database, auth, channels, config::Config, http, voice::Voice};
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{Path, State},
    http::{HeaderMap, Method, Request, StatusCode, header},
    response::IntoResponse,
    routing::post,
};
use futures_util::{SinkExt, StreamExt};
use protocol::{
    activities::{
        ActivityAction, ActivityActionRequest, ActivityCloseReason, ActivityJoinRole, ActivityKind,
        ActivityPayload, ActivityPhase, ActivityState, ChessAction, ChessColor, ChessCreateConfig,
        ChessEndReason, ChessSidePreference, ChessTimeControlPreset, CreateActivityConfig,
        CreateActivityRequest, JoinActivityRequest, MAX_ACTIVITIES_PER_CHANNEL,
    },
    admin::AdminAction,
    auth::{RedeemRequest, Role},
    channels::ChannelKind,
    realtime::{ClientFrame, ServerFrame},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tempfile::TempDir;
use tokio::{net::TcpStream, task::JoinHandle, time::timeout};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message as WsMessage, client::IntoClientRequest},
};
use tower::ServiceExt;

const ORIGIN: &str = "https://tauri.localhost";
const KEY: &str = "test-api-key";
const SECRET: &str = "voice-roomservice-test-secret-0000";

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[derive(Default)]
struct MultiRoomService {
    rooms: Mutex<HashMap<Uuid, Vec<Value>>>,
}

impl MultiRoomService {
    fn set_participants(&self, channel: Uuid, sessions: &[Uuid]) {
        let list = sessions
            .iter()
            .map(|sid| json!({ "identity": sid.to_string(), "state": "ACTIVE" }))
            .collect();
        self.rooms.lock().unwrap().insert(channel, list);
    }

    fn clear_room(&self, channel: Uuid) {
        self.rooms.lock().unwrap().remove(&channel);
    }
}

async fn mock_room_service(
    State(state): State<Arc<MultiRoomService>>,
    Path(method): Path<String>,
    _headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    match method.as_str() {
        "ListRooms" => {
            let names: Vec<String> = body["names"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            let rooms = state.rooms.lock().unwrap();
            let active: Vec<Value> = names
                .into_iter()
                .filter_map(|name| {
                    let id: Uuid = name.parse().ok()?;
                    rooms.get(&id).filter(|p| !p.is_empty())?;
                    Some(json!({ "name": name }))
                })
                .collect();
            Json(json!({ "rooms": active }))
        }
        "ListParticipants" => {
            let room: Uuid = body["room"].as_str().unwrap().parse().unwrap();
            let participants = state
                .rooms
                .lock()
                .unwrap()
                .get(&room)
                .cloned()
                .unwrap_or_default();
            Json(json!({ "participants": participants }))
        }
        "RemoveParticipant" | "DeleteRoom" => Json(json!({})),
        _ => Json(json!({})),
    }
}

struct TestEnv {
    _dir: TempDir,
    app: Router,
    pool: sqlx::SqlitePool,
    address: SocketAddr,
    lk_service: Arc<MultiRoomService>,
    voice: Voice,
    voice_channel: Uuid,
    _app_handle: JoinHandle<()>,
    _lk_handle: JoinHandle<()>,
}

impl Drop for TestEnv {
    fn drop(&mut self) {
        self._app_handle.abort();
        self._lk_handle.abort();
    }
}

impl TestEnv {
    async fn start(grace: Duration) -> Self {
        let dir = TempDir::new().unwrap();
        let config = Config {
            db_path: dir.path().join("test.sqlite3"),
            seed_path: dir.path().join("channels.toml"),
            listen: "127.0.0.1:0".parse().unwrap(),
            trusted_caddy_ip: "127.0.0.1".parse().unwrap(),
            allowed_origins: vec![ORIGIN.parse().unwrap()],
            redeem_attempts: 100,
        };
        tokio::fs::write(
            &config.seed_path,
            include_str!("../../../../deploy/channels.toml"),
        )
        .await
        .unwrap();
        let db = Database::open(&config).await.unwrap();
        let pool = db.pool.clone();
        let voice_channel = channels::list(&pool)
            .await
            .unwrap()
            .into_iter()
            .find(|c| c.kind == ChannelKind::Voice)
            .unwrap()
            .id;

        let lk_service = Arc::new(MultiRoomService::default());
        let lk_router = Router::new()
            .route(
                "/twirp/livekit.RoomService/{method}",
                post(mock_room_service),
            )
            .with_state(lk_service.clone());
        let lk_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let lk_url = format!("http://{}", lk_listener.local_addr().unwrap());
        let lk_handle = tokio::spawn(async move {
            axum::serve(lk_listener, lk_router).await.unwrap();
        });

        let voice = Voice::new(&lk_url, KEY.into(), SECRET.into()).unwrap();
        let manager = ActivityManager::with_grace(grace);
        let app = http::router_with_voice_and_activities(db, &config, voice.clone(), manager)
            .await
            .unwrap();
        let app_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = app_listener.local_addr().unwrap();
        let app_clone = app.clone();
        let app_handle = tokio::spawn(async move {
            axum::serve(
                app_listener,
                app_clone.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });

        Self {
            _dir: dir,
            app,
            pool,
            address,
            lk_service,
            voice,
            voice_channel,
            _app_handle: app_handle,
            _lk_handle: lk_handle,
        }
    }

    async fn create_user(&self, nick: &str, role: Role) -> (String, Uuid, Uuid) {
        let code = auth::issue_code(&self.pool, auth::InviteFor::Registration { uses: 1 }, 5)
            .await
            .unwrap();
        let grant = auth::redeem(
            &self.pool,
            RedeemRequest::Registration {
                code,
                nickname: nick.into(),
                display_name: Some(nick.into()),
                status: None,
                bio: None,
                avatar_png: None,
            },
        )
        .await
        .unwrap();
        let (session_id, user) = auth::active_session(&self.pool, &grant.token)
            .await
            .unwrap()
            .unwrap();
        if role != Role::Member {
            auth::set_role(&self.pool, user.id, role).await.unwrap();
        }
        (grant.token, session_id, user.id)
    }

    async fn send_req(
        &self,
        method: Method,
        uri: &str,
        token: &str,
        body: Option<Value>,
    ) -> (StatusCode, Vec<u8>) {
        let req = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::ORIGIN, ORIGIN)
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(body.map_or_else(Body::empty, |v| Body::from(serde_json::to_vec(&v).unwrap())))
            .unwrap();
        let resp = self.app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        (status, bytes.to_vec())
    }

    async fn connect_ws(&self, token: &str) -> (Socket, Vec<ActivitySummary>) {
        let mut req = format!("ws://{}/api/v1/ws", self.address)
            .into_client_request()
            .unwrap();
        req.headers_mut()
            .append(header::ORIGIN, ORIGIN.parse().unwrap());
        let (mut socket, _) = connect_async(req).await.unwrap();
        let auth_frame = serde_json::to_string(&ClientFrame::Auth {
            token: token.into(),
        })
        .unwrap();
        socket
            .send(WsMessage::Text(auth_frame.into()))
            .await
            .unwrap();
        let snapshot = loop {
            let msg = timeout(Duration::from_secs(5), socket.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let WsMessage::Text(text) = msg else {
                continue;
            };
            let frame: ServerFrame = serde_json::from_str(&text).unwrap();
            if let ServerFrame::ActivitySnapshot { activities } = frame {
                break activities;
            }
        };
        (socket, snapshot)
    }

    async fn trigger_voice_sync(&self) {
        self.voice.handle_webhook_for_test();
    }
}

async fn next_activity_frame(socket: &mut Socket) -> ServerFrame {
    loop {
        let msg = timeout(Duration::from_secs(4), socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let WsMessage::Text(text) = msg else {
            continue;
        };
        let frame: ServerFrame = serde_json::from_str(&text).unwrap();
        match frame {
            ServerFrame::ActivityUpdated { .. }
            | ServerFrame::ActivityClosed { .. }
            | ServerFrame::ActivitySnapshot { .. } => return frame,
            _ => {}
        }
    }
}

#[tokio::test]
async fn lifecycle_limits_permissions_and_ws_scoping() {
    let env = TestEnv::start(Duration::from_secs(60)).await;
    let (tok_a, sid_a, uid_a) = env.create_user("alice", Role::Member).await;
    let (tok_b, sid_b, uid_b) = env.create_user("bob", Role::Member).await;
    let (tok_c, _sid_c, uid_c) = env.create_user("carol", Role::Member).await;
    let ch = env.voice_channel;

    // Not in voice channel -> 409 Conflict.
    let (status, _) = env
        .send_req(
            Method::POST,
            &format!("/api/v1/channels/{ch}/activities"),
            &tok_a,
            Some(
                serde_json::to_value(CreateActivityRequest {
                    kind: ActivityKind::Chess,
                    config: None,
                })
                .unwrap(),
            ),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    env.lk_service.set_participants(ch, &[sid_a, sid_b]);
    env.trigger_voice_sync().await;
    tokio::time::sleep(Duration::from_millis(80)).await;

    let (mut ws_a, init_a) = env.connect_ws(&tok_a).await;
    let (mut ws_c, init_c) = env.connect_ws(&tok_c).await;
    assert!(init_a.is_empty());
    assert!(init_c.is_empty());

    // Alice creates chess activity.
    let (status, body) = env
        .send_req(
            Method::POST,
            &format!("/api/v1/channels/{ch}/activities"),
            &tok_a,
            Some(
                serde_json::to_value(CreateActivityRequest {
                    kind: ActivityKind::Chess,
                    config: Some(CreateActivityConfig::Chess(ChessCreateConfig {
                        time_control: Some(ChessTimeControlPreset::Blitz3_2),
                        side: Some(ChessSidePreference::White),
                    })),
                })
                .unwrap(),
            ),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let created: ActivityState = serde_json::from_slice(&body).unwrap();
    assert_eq!(created.revision, 1);

    // Alice (in voice channel) gets full state; Carol (outside voice channel) gets summary only.
    match next_activity_frame(&mut ws_a).await {
        ServerFrame::ActivityUpdated { summary, state } => {
            assert_eq!(summary.id, created.id);
            assert!(state.is_some());
        }
        other => panic!("unexpected frame: {other:?}"),
    }
    match next_activity_frame(&mut ws_c).await {
        ServerFrame::ActivityUpdated { summary, state } => {
            assert_eq!(summary.id, created.id);
            assert!(state.is_none());
        }
        other => panic!("unexpected frame: {other:?}"),
    }

    // Carol cannot GET full activity state (not in voice channel).
    let (status, _) = env
        .send_req(
            Method::GET,
            &format!("/api/v1/activities/{}", created.id),
            &tok_c,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Alice cannot be seated in a second activity simultaneously.
    let (status, _) = env
        .send_req(
            Method::POST,
            &format!("/api/v1/channels/{ch}/activities"),
            &tok_a,
            Some(
                serde_json::to_value(CreateActivityRequest {
                    kind: ActivityKind::Chess,
                    config: None,
                })
                .unwrap(),
            ),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Bob joins as black, starts game, and Alice tries a stale expected_revision -> 409.
    let (status, body) = env
        .send_req(
            Method::POST,
            &format!("/api/v1/activities/{}/join", created.id),
            &tok_b,
            Some(
                serde_json::to_value(JoinActivityRequest {
                    role: Some(ActivityJoinRole::Player),
                    slot: Some("black".into()),
                })
                .unwrap(),
            ),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let joined: ActivityState = serde_json::from_slice(&body).unwrap();
    assert_eq!(joined.seats.len(), 2);

    let (status, body) = env
        .send_req(
            Method::POST,
            &format!("/api/v1/activities/{}/action", created.id),
            &tok_a,
            Some(
                serde_json::to_value(ActivityActionRequest {
                    expected_revision: Some(joined.revision),
                    action: ActivityAction::Chess(ChessAction::StartGame {}),
                })
                .unwrap(),
            ),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let started: ActivityState = serde_json::from_slice(&body).unwrap();
    assert_eq!(started.phase, ActivityPhase::Playing);

    let (status, _) = env
        .send_req(
            Method::POST,
            &format!("/api/v1/activities/{}/action", created.id),
            &tok_a,
            Some(
                serde_json::to_value(ActivityActionRequest {
                    expected_revision: Some(joined.revision),
                    action: ActivityAction::Chess(ChessAction::MakeMove {
                        from: "e2".into(),
                        to: "e4".into(),
                        promotion: None,
                    }),
                })
                .unwrap(),
            ),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Creator cannot delete while playing.
    let (status, _) = env
        .send_req(
            Method::DELETE,
            &format!("/api/v1/activities/{}", created.id),
            &tok_a,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Verify channel limit of 8 activities using 8 distinct users.
    let mut extra_tokens = Vec::new();
    let mut extra_sids = vec![sid_a, sid_b];
    for i in 0..8 {
        let (tok, sid, _uid) = env.create_user(&format!("user{i}"), Role::Member).await;
        extra_tokens.push(tok);
        extra_sids.push(sid);
    }
    env.lk_service.set_participants(ch, &extra_sids);
    env.trigger_voice_sync().await;
    tokio::time::sleep(Duration::from_millis(80)).await;

    for tok in &extra_tokens[..MAX_ACTIVITIES_PER_CHANNEL - 1] {
        let (status, _) = env
            .send_req(
                Method::POST,
                &format!("/api/v1/channels/{ch}/activities"),
                tok,
                Some(
                    serde_json::to_value(CreateActivityRequest {
                        kind: ActivityKind::Chess,
                        config: None,
                    })
                    .unwrap(),
                ),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED);
    }
    // 9th activity in same channel rejected.
    let (status, _) = env
        .send_req(
            Method::POST,
            &format!("/api/v1/channels/{ch}/activities"),
            &extra_tokens[7],
            Some(
                serde_json::to_value(CreateActivityRequest {
                    kind: ActivityKind::Chess,
                    config: None,
                })
                .unwrap(),
            ),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Alice can still spectate another user's activity while seated in her own!
    let (status, list_bytes) = env
        .send_req(Method::GET, "/api/v1/activities", &tok_a, None)
        .await;
    assert_eq!(status, StatusCode::OK);
    let summaries: Vec<ActivitySummary> = serde_json::from_slice(&list_bytes).unwrap();
    let other_id = summaries.iter().find(|s| s.id != created.id).unwrap().id;
    let (status, _) = env
        .send_req(
            Method::POST,
            &format!("/api/v1/activities/{other_id}/join"),
            &tok_a,
            Some(
                serde_json::to_value(JoinActivityRequest {
                    role: Some(ActivityJoinRole::Spectator),
                    slot: None,
                })
                .unwrap(),
            ),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let _ = (uid_a, uid_b, uid_c);
}

#[tokio::test]
async fn grace_period_reconnect_and_forfeit_and_immediate_evictions() {
    let env = TestEnv::start(Duration::from_millis(220)).await;
    let (tok_a, sid_a, uid_a) = env.create_user("alice", Role::Member).await;
    let (tok_b, sid_b, uid_b) = env.create_user("bob", Role::Member).await;
    let (tok_admin, _sid_adm, _uid_adm) = env.create_user("boss", Role::Admin).await;
    let ch = env.voice_channel;

    env.lk_service.set_participants(ch, &[sid_a, sid_b]);
    env.trigger_voice_sync().await;
    tokio::time::sleep(Duration::from_millis(80)).await;

    let (ws_a, _) = env.connect_ws(&tok_a).await;

    let (_, body) = env
        .send_req(
            Method::POST,
            &format!("/api/v1/channels/{ch}/activities"),
            &tok_a,
            Some(
                serde_json::to_value(CreateActivityRequest {
                    kind: ActivityKind::Chess,
                    config: Some(CreateActivityConfig::Chess(ChessCreateConfig {
                        time_control: Some(ChessTimeControlPreset::Unlimited),
                        side: Some(ChessSidePreference::White),
                    })),
                })
                .unwrap(),
            ),
        )
        .await;
    let created: ActivityState = serde_json::from_slice(&body).unwrap();
    env.send_req(
        Method::POST,
        &format!("/api/v1/activities/{}/join", created.id),
        &tok_b,
        Some(
            serde_json::to_value(JoinActivityRequest {
                role: Some(ActivityJoinRole::Player),
                slot: Some("black".into()),
            })
            .unwrap(),
        ),
    )
    .await;
    env.send_req(
        Method::POST,
        &format!("/api/v1/activities/{}/action", created.id),
        &tok_a,
        Some(
            serde_json::to_value(ActivityActionRequest {
                expected_revision: None,
                action: ActivityAction::Chess(ChessAction::StartGame {}),
            })
            .unwrap(),
        ),
    )
    .await;

    // Bob drops voice -> grace timer starts.
    env.lk_service.set_participants(ch, &[sid_a]);
    env.trigger_voice_sync().await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    let (_, body) = env
        .send_req(
            Method::GET,
            &format!("/api/v1/activities/{}", created.id),
            &tok_a,
            None,
        )
        .await;
    let state: ActivityState = serde_json::from_slice(&body).unwrap();
    assert_eq!(state.phase, ActivityPhase::Playing);
    assert!(
        state
            .seats
            .iter()
            .find(|s| s.user_id == uid_b)
            .unwrap()
            .disconnected_until
            .is_some()
    );

    // Bob reconnects before 220ms grace expires -> seamlessly restored!
    env.lk_service.set_participants(ch, &[sid_a, sid_b]);
    env.trigger_voice_sync().await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    let (_, body) = env
        .send_req(
            Method::GET,
            &format!("/api/v1/activities/{}", created.id),
            &tok_a,
            None,
        )
        .await;
    let state: ActivityState = serde_json::from_slice(&body).unwrap();
    assert!(
        state
            .seats
            .iter()
            .find(|s| s.user_id == uid_b)
            .unwrap()
            .disconnected_until
            .is_none()
    );

    // Bob drops again and does NOT return -> DisconnectForfeit after grace!
    env.lk_service.set_participants(ch, &[sid_a]);
    env.trigger_voice_sync().await;
    tokio::time::sleep(Duration::from_millis(420)).await;
    let (_, body) = env
        .send_req(
            Method::GET,
            &format!("/api/v1/activities/{}", created.id),
            &tok_a,
            None,
        )
        .await;
    let state: ActivityState = serde_json::from_slice(&body).unwrap();
    assert_eq!(state.phase, ActivityPhase::Finished);
    let ActivityPayload::Chess(chess) = state.payload;
    assert_eq!(
        chess.outcome.unwrap().reason,
        ChessEndReason::DisconnectForfeit
    );
    assert_eq!(chess.white_player_id, Some(uid_a));
    assert_eq!(chess.black_player_id, None);

    // Alice logs out -> immediately evicted (0s grace), activity becomes empty and auto-closes!
    let (status, _) = env
        .send_req(Method::POST, "/api/v1/auth/logout", &tok_a, None)
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, list_bytes) = env
        .send_req(Method::GET, "/api/v1/activities", &tok_admin, None)
        .await;
    assert_eq!(status, StatusCode::OK);
    let list: Vec<ActivitySummary> = serde_json::from_slice(&list_bytes).unwrap();
    assert!(list.is_empty());

    // Admin disconnect immediately forfeits and closes on channel delete.
    let (tok_d, sid_d, uid_d) = env.create_user("dave", Role::Member).await;
    let (tok_e, sid_e, _uid_e) = env.create_user("erin", Role::Member).await;
    env.lk_service.set_participants(ch, &[sid_d, sid_e]);
    env.trigger_voice_sync().await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    let (_, body) = env
        .send_req(
            Method::POST,
            &format!("/api/v1/channels/{ch}/activities"),
            &tok_d,
            Some(
                serde_json::to_value(CreateActivityRequest {
                    kind: ActivityKind::Chess,
                    config: None,
                })
                .unwrap(),
            ),
        )
        .await;
    let act2: ActivityState = serde_json::from_slice(&body).unwrap();
    env.send_req(
        Method::POST,
        &format!("/api/v1/activities/{}/join", act2.id),
        &tok_e,
        Some(
            serde_json::to_value(JoinActivityRequest {
                role: Some(ActivityJoinRole::Player),
                slot: Some("black".into()),
            })
            .unwrap(),
        ),
    )
    .await;
    env.send_req(
        Method::POST,
        &format!("/api/v1/activities/{}/action", act2.id),
        &tok_d,
        Some(
            serde_json::to_value(ActivityActionRequest {
                expected_revision: None,
                action: ActivityAction::Chess(ChessAction::StartGame {}),
            })
            .unwrap(),
        ),
    )
    .await;

    // Admin disconnects Dave -> Erin immediately wins by DisconnectForfeit!
    let (status, _) = env
        .send_req(
            Method::POST,
            "/api/v1/admin",
            &tok_admin,
            Some(serde_json::to_value(AdminAction::Disconnect { user_id: uid_d }).unwrap()),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, body) = env
        .send_req(
            Method::GET,
            &format!("/api/v1/activities/{}", act2.id),
            &tok_e,
            None,
        )
        .await;
    let act2_after: ActivityState = serde_json::from_slice(&body).unwrap();
    assert_eq!(act2_after.phase, ActivityPhase::Finished);
    let ActivityPayload::Chess(chess2) = act2_after.payload;
    assert_eq!(chess2.outcome.unwrap().winner, Some(ChessColor::Black));

    // Admin deletes the voice channel -> activity closes with ChannelDeleted.
    let (mut ws_e, _) = env.connect_ws(&tok_e).await;
    let (status, _) = env
        .send_req(
            Method::DELETE,
            &format!("/api/v1/channels/{ch}"),
            &tok_admin,
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    match next_activity_frame(&mut ws_e).await {
        ServerFrame::ActivityClosed {
            activity_id,
            channel_id,
            reason,
        } => {
            assert_eq!(activity_id, act2.id);
            assert_eq!(channel_id, ch);
            assert_eq!(reason, ActivityCloseReason::ChannelDeleted);
        }
        other => panic!("expected ActivityClosed, got {other:?}"),
    }

    env.lk_service.clear_room(ch);
    drop(ws_a);
}
