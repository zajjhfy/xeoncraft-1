use super::*;
use crate::realtime::{EVENT_CAPACITY, MAX_PRE_AUTH_PER_IP};
use axum::body::{Body, to_bytes};
use futures_util::{SinkExt, StreamExt};
use protocol::realtime::{
    ActivityMode, ClientFrame, PROTOCOL_CLOSED, PublicActivity, SESSION_CLOSED, ServerFrame,
};
use sqlx::SqlitePool;
use tempfile::TempDir;
use tokio::{net::TcpStream, task::JoinHandle, time::timeout};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Error as WsError, Message as WsMessage, client::IntoClientRequest},
};
use tower::ServiceExt;

const ORIGIN: &str = "https://tauri.localhost";
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct TestServer {
    _directory: TempDir,
    listener: JoinHandle<()>,
    address: SocketAddr,
    app: Router,
    pool: SqlitePool,
    media_dir: std::path::PathBuf,
    realtime: Realtime,
    channel: Uuid,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

impl TestServer {
    async fn start() -> Self {
        Self::start_with_realtime(Realtime::default()).await
    }

    async fn start_with_typing_ttl(ttl: Duration) -> Self {
        Self::start_with_realtime(Realtime::with_typing_ttl(ttl)).await
    }

    async fn start_with_realtime(realtime: Realtime) -> Self {
        let directory = TempDir::new().unwrap();
        let config = Config {
            db_path: directory.path().join("test.sqlite3"),
            seed_path: directory.path().join("channels.toml"),
            listen: "127.0.0.1:0".parse().unwrap(),
            trusted_caddy_ip: "127.0.0.1".parse().unwrap(),
            allowed_origins: vec![ORIGIN.parse().unwrap()],
            redeem_attempts: 10,
        };
        tokio::fs::write(
            &config.seed_path,
            include_str!("../../../../deploy/channels.toml"),
        )
        .await
        .unwrap();
        let db = Database::open(&config).await.unwrap();
        let pool = db.pool.clone();
        let media_dir = db.media_dir.clone();
        let channel = channels::list(&pool)
            .await
            .unwrap()
            .into_iter()
            .find(|channel| channel.slug == "general")
            .unwrap()
            .id;
        let app = router_with_realtime(db, &config, realtime.clone())
            .await
            .unwrap();
        let listener = tokio::net::TcpListener::bind(config.listen).await.unwrap();
        let address = listener.local_addr().unwrap();
        let application = app.clone();
        let listener = tokio::spawn(async move {
            axum::serve(
                listener,
                application.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        Self {
            _directory: directory,
            listener,
            address,
            app,
            pool,
            media_dir,
            realtime,
            channel,
        }
    }

    fn upgrade_request(&self, query: &str, origins: &[&str]) -> axum::http::Request<()> {
        let mut request = format!("ws://{}/api/v1/ws{query}", self.address)
            .into_client_request()
            .unwrap();
        for origin in origins {
            request
                .headers_mut()
                .append(header::ORIGIN, origin.parse().unwrap());
        }
        request
    }

    async fn socket(&self) -> Socket {
        connect_async(self.upgrade_request("", &[ORIGIN]))
            .await
            .unwrap()
            .0
    }

    async fn ready_socket(&self, token: &str) -> Socket {
        self.connect_as(token).await.0
    }

    async fn connect_as(&self, token: &str) -> (Socket, Vec<Uuid>) {
        let mut socket = self.socket().await;
        frame(
            &mut socket,
            ClientFrame::Auth {
                token: token.into(),
            },
        )
        .await;
        assert!(matches!(event(&mut socket).await, ServerFrame::Ready));
        let online_users = presence(&mut socket).await;
        assert!(matches!(
            event(&mut socket).await,
            ServerFrame::ActivitySnapshot { .. }
        ));
        (socket, online_users)
    }

    async fn user(&self, name: &str) -> (String, Uuid) {
        let code = auth::issue_code(&self.pool, auth::InviteFor::Registration { uses: 1 }, 5)
            .await
            .unwrap();
        let token = auth::redeem(
            &self.pool,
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
        .token;
        let user = auth::session_user(&self.pool, &token)
            .await
            .unwrap()
            .unwrap();
        let record = auth::sessions(&self.pool, user.id).await.unwrap().remove(0);
        (token, record.id.parse().unwrap())
    }

    async fn request(
        &self,
        token: &str,
        path: &str,
        payload: Option<&SendMessageRequest>,
    ) -> (StatusCode, serde_json::Value) {
        let request = Request::builder()
            .method(if payload.is_some() {
                Method::POST
            } else {
                Method::GET
            })
            .uri(format!("/api/v1/channels/{}/messages{path}", self.channel))
            .header(header::ORIGIN, ORIGIN)
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(payload.map_or_else(Body::empty, |value| {
                Body::from(serde_json::to_vec(value).unwrap())
            }))
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let (parts, body) = response.into_parts();
        let json = serde_json::from_slice(&to_bytes(body, usize::MAX).await.unwrap()).unwrap();
        (parts.status, json)
    }
}

async fn frame(socket: &mut Socket, frame: ClientFrame) {
    socket
        .send(WsMessage::Text(
            serde_json::to_string(&frame).unwrap().into(),
        ))
        .await
        .unwrap();
}

async fn receive(socket: &mut Socket) -> WsMessage {
    timeout(Duration::from_secs(20), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}

async fn event(socket: &mut Socket) -> ServerFrame {
    let WsMessage::Text(text) = receive(socket).await else {
        panic!("expected application event")
    };
    serde_json::from_str(&text).unwrap()
}

async fn presence(socket: &mut Socket) -> Vec<Uuid> {
    let ServerFrame::PresenceSnapshot {
        online_user_ids, ..
    } = presence_frame(socket).await
    else {
        unreachable!()
    };
    online_user_ids
}

async fn presence_frame(socket: &mut Socket) -> ServerFrame {
    loop {
        match event(socket).await {
            snapshot @ ServerFrame::PresenceSnapshot { .. } => return snapshot,
            ServerFrame::MemberUpdated { .. } | ServerFrame::ActivitySnapshot { .. } => {}
            _ => panic!("expected presence snapshot"),
        }
    }
}

#[tokio::test]
async fn activity_combines_devices_and_keeps_invisible_mode_private_on_reconnect() {
    let server = TestServer::start().await;
    let (observer, _) = server.user("Observer").await;
    let (participant, _) = server.user("Participant").await;
    let participant_id = auth::session_user(&server.pool, &participant)
        .await
        .unwrap()
        .unwrap()
        .id;
    let mut observer = server.ready_socket(&observer).await;
    let mut first = server.ready_socket(&participant).await;
    assert!(matches!(
        presence_frame(&mut observer).await,
        ServerFrame::PresenceSnapshot { activity: Some(activity), .. }
            if activity[&participant_id] == PublicActivity::Online
    ));
    let mut second = server.ready_socket(&participant).await;
    frame(&mut first, ClientFrame::SetIdle { idle: true }).await;
    assert!(
        timeout(Duration::from_millis(100), presence_frame(&mut observer))
            .await
            .is_err()
    );
    frame(&mut second, ClientFrame::SetIdle { idle: true }).await;
    assert!(matches!(
        presence_frame(&mut observer).await,
        ServerFrame::PresenceSnapshot { activity: Some(activity), .. }
            if activity[&participant_id] == PublicActivity::Away
    ));
    frame(&mut first, ClientFrame::SetIdle { idle: false }).await;
    assert!(matches!(
        presence_frame(&mut observer).await,
        ServerFrame::PresenceSnapshot { activity: Some(activity), .. }
            if activity[&participant_id] == PublicActivity::Online
    ));
    frame(
        &mut first,
        ClientFrame::SetActivityMode {
            mode: ActivityMode::DoNotDisturb,
        },
    )
    .await;
    assert!(matches!(
        presence_frame(&mut observer).await,
        ServerFrame::PresenceSnapshot { own_mode: Some(ActivityMode::Online), activity: Some(activity), .. }
            if activity[&participant_id] == PublicActivity::DoNotDisturb
    ));
    frame(
        &mut second,
        ClientFrame::SetActivityMode {
            mode: ActivityMode::Invisible,
        },
    )
    .await;
    assert!(matches!(
        presence_frame(&mut observer).await,
        ServerFrame::PresenceSnapshot { own_mode: Some(ActivityMode::Online), online_user_ids, activity: Some(activity) }
            if !online_user_ids.contains(&participant_id) && !activity.contains_key(&participant_id)
    ));

    first.close(None).await.unwrap();
    second.close(None).await.unwrap();
    let mut reconnect = server.socket().await;
    frame(&mut reconnect, ClientFrame::Auth { token: participant }).await;
    assert!(matches!(event(&mut reconnect).await, ServerFrame::Ready));
    assert!(matches!(
        presence_frame(&mut reconnect).await,
        ServerFrame::PresenceSnapshot { own_mode: Some(ActivityMode::Invisible), online_user_ids, .. }
            if !online_user_ids.contains(&participant_id)
    ));
    assert!(
        timeout(Duration::from_millis(100), presence_frame(&mut observer))
            .await
            .is_err()
    );
}

async fn receive_without_member_events(socket: &mut Socket) -> WsMessage {
    loop {
        let message = receive(socket).await;
        if !matches!(
            &message,
            WsMessage::Text(text) if matches!(
                serde_json::from_str::<ServerFrame>(text),
                Ok(ServerFrame::PresenceSnapshot { .. } | ServerFrame::MemberUpdated { .. })
            )
        ) {
            return message;
        }
    }
}

async fn assert_close(socket: &mut Socket, code: u16) {
    let WsMessage::Close(Some(frame)) = receive_without_member_events(socket).await else {
        panic!("expected close")
    };
    assert_eq!(u16::from(frame.code), code);
}

#[tokio::test]
async fn profile_edits_and_external_role_changes_reach_another_user_over_websocket() {
    let server = TestServer::start().await;
    let (writer, _) = server.user("Writer").await;
    let (reader, _) = server.user("Reader").await;
    let mut observer = server.ready_socket(&reader).await;

    for (alias, status, bio) in [("New alias", "На связи", "Описание"), ("Writer", "", "")]
    {
        let request = Request::post("/api/v1/profile")
            .header(header::ORIGIN, ORIGIN)
            .header(header::AUTHORIZATION, format!("Bearer {writer}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                serde_json::json!({"display_name": alias, "status": status, "bio": bio})
                    .to_string(),
            ))
            .unwrap();
        let response = server.app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let saved: AccountProfile =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();

        loop {
            if let ServerFrame::MemberUpdated {
                member,
                profile: Some(profile),
            } = event(&mut observer).await
                && profile == saved
            {
                assert_eq!(member.user, saved.user);
                assert_eq!(member.nickname.as_deref(), Some(saved.nickname.as_str()));
                assert_eq!(member.status, saved.status);
                break;
            }
        }
    }

    let id = auth::session_user(&server.pool, &writer)
        .await
        .unwrap()
        .unwrap()
        .id;
    assert!(
        auth::set_role(&server.pool, id, protocol::auth::Role::Admin)
            .await
            .unwrap()
    );
    loop {
        if let ServerFrame::MemberUpdated {
            profile: Some(profile),
            ..
        } = event(&mut observer).await
            && profile.user.id == id
        {
            assert_eq!(profile.role, protocol::auth::Role::Admin);
            break;
        }
    }
}

#[tokio::test]
async fn presence_tracks_authenticated_connections_until_the_last_socket_closes() {
    let server = TestServer::start().await;
    let (observer, _) = server.user("Observer").await;
    let (participant, _) = server.user("Participant").await;
    let observer_id = auth::session_user(&server.pool, &observer)
        .await
        .unwrap()
        .unwrap()
        .id;
    let participant_id = auth::session_user(&server.pool, &participant)
        .await
        .unwrap()
        .unwrap()
        .id;
    let (mut observer, initial) = server.connect_as(&observer).await;
    assert_eq!(initial, [observer_id]);

    let mut first = server.ready_socket(&participant).await;
    let mut both = [observer_id, participant_id];
    both.sort_unstable();
    assert_eq!(presence(&mut observer).await, both);

    let code = auth::issue_code(
        &server.pool,
        auth::InviteFor::DeviceLogin {
            user_id: participant_id,
        },
        5,
    )
    .await
    .unwrap();
    let grant = auth::redeem(&server.pool, RedeemRequest::DeviceLogin { code })
        .await
        .unwrap();
    let (mut second, current) = server.connect_as(&grant.token).await;
    assert_eq!(current, both);
    first.close(None).await.unwrap();
    assert!(
        timeout(Duration::from_millis(100), presence(&mut observer))
            .await
            .is_err()
    );
    second.close(None).await.unwrap();
    assert_eq!(presence(&mut observer).await, [observer_id]);
}

#[tokio::test]
async fn websocket_requires_exact_origin_and_first_frame_authentication() {
    let server = TestServer::start().await;
    for origins in [
        &[][..],
        &["null"],
        &["https://other.invalid"],
        &[ORIGIN, ORIGIN],
    ] {
        let error = connect_async(server.upgrade_request("", origins))
            .await
            .unwrap_err();
        assert!(
            matches!(error, WsError::Http(response) if response.status() == StatusCode::FORBIDDEN)
        );
    }
    let error = connect_async(server.upgrade_request("?token=placeholder", &[ORIGIN]))
        .await
        .unwrap_err();
    assert!(
        matches!(error, WsError::Http(response) if response.status() == StatusCode::BAD_REQUEST)
    );

    let mut silent = server.socket().await;
    let mut invalid = server.socket().await;
    frame(
        &mut invalid,
        ClientFrame::Auth {
            token: "invalid".into(),
        },
    )
    .await;
    assert_close(&mut invalid, SESSION_CLOSED).await;
    let mut out_of_order = server.socket().await;
    frame(&mut out_of_order, ClientFrame::Pong { id: "1".into() }).await;
    assert_close(&mut out_of_order, PROTOCOL_CLOSED).await;
    assert_close(&mut silent, PROTOCOL_CLOSED).await;
}

#[tokio::test]
async fn heartbeat_checks_revoked_and_expired_sessions_and_matches_pong() {
    let server = TestServer::start().await;
    let (active, _) = server.user("Active").await;
    let (revoked, revoked_id) = server.user("Revoked").await;
    let (expired, expired_id) = server.user("Expired").await;
    let mut active = server.ready_socket(&active).await;
    let mut revoked = server.ready_socket(&revoked).await;
    let mut expired = server.ready_socket(&expired).await;
    assert!(
        auth::revoke_session(&server.pool, revoked_id)
            .await
            .unwrap()
    );
    sqlx::query("UPDATE sessions SET created_at = 1, expires_at = 2 WHERE id = ?")
        .bind(expired_id.to_string())
        .execute(&server.pool)
        .await
        .unwrap();

    let WsMessage::Text(ping) = receive_without_member_events(&mut active).await else {
        panic!("expected heartbeat")
    };
    let ServerFrame::Ping { id } = serde_json::from_str(&ping).unwrap() else {
        panic!("expected heartbeat")
    };
    frame(&mut active, ClientFrame::Pong { id }).await;
    assert!(
        timeout(
            Duration::from_millis(100),
            receive_without_member_events(&mut active)
        )
        .await
        .is_err()
    );
    frame(&mut active, ClientFrame::Pong { id: "wrong".into() }).await;
    assert_close(&mut active, PROTOCOL_CLOSED).await;
    assert_close(&mut revoked, SESSION_CLOSED).await;
    assert_close(&mut expired, SESSION_CLOSED).await;
}

#[tokio::test]
async fn broadcasts_only_new_commits_and_recovers_a_commit_without_a_broadcast() {
    let server = TestServer::start().await;
    let (writer, _) = server.user("Writer").await;
    let (reader, _) = server.user("Reader").await;
    let mut socket = server.ready_socket(&reader).await;
    let draft = SendMessageRequest {
        client_message_id: Uuid::new_v4(),
        body: "first".into(),
        reply_to_id: None,
        images: None,
    };
    let (status, created) = server.request(&writer, "", Some(&draft)).await;
    assert_eq!(status, StatusCode::CREATED);
    let WsMessage::Text(created_event) = receive_without_member_events(&mut socket).await else {
        panic!("expected message")
    };
    let ServerFrame::MessageCreated { message } = serde_json::from_str(&created_event).unwrap()
    else {
        panic!("expected message")
    };
    assert_eq!(serde_json::to_value(message).unwrap(), created);
    let (_, history) = server.request(&reader, "?after=0", None).await;
    assert_eq!(history["messages"][0], created);
    assert_eq!(
        server.request(&writer, "", Some(&draft)).await,
        (StatusCode::OK, created)
    );
    let changed = SendMessageRequest {
        body: "different".into(),
        ..draft
    };
    assert_eq!(
        server.request(&writer, "", Some(&changed)).await.0,
        StatusCode::CONFLICT
    );

    // Simulate the failure window after SQLite commits and before HTTP publishes the event.
    let skipped = SendMessageRequest {
        client_message_id: Uuid::new_v4(),
        body: "skipped".into(),
        reply_to_id: None,
        images: None,
    };
    let outcome = messages::send(
        &server.pool,
        &server.pool,
        &server.media_dir,
        &writer,
        server.channel,
        skipped,
    )
    .await
    .unwrap();
    assert!(matches!(
        outcome,
        messages::SendOutcome::Created { message, .. } if message.seq == "2"
    ));
    assert!(
        timeout(
            Duration::from_millis(100),
            receive_without_member_events(&mut socket)
        )
        .await
        .is_err()
    );
    let (_, catch_up) = server.request(&reader, "?after=1", None).await;
    assert_eq!(catch_up["snapshot_seq"], "2");
    assert_eq!(catch_up["messages"].as_array().unwrap().len(), 1);
    assert_eq!(catch_up["messages"][0]["body"], "skipped");
}

#[tokio::test]
async fn a_lagging_subscription_closes_with_a_retryable_code() {
    let server = TestServer::start().await;
    let (token, _) = server.user("Reader").await;
    let draft = SendMessageRequest {
        client_message_id: Uuid::new_v4(),
        body: "first".into(),
        reply_to_id: None,
        images: None,
    };
    let (_, created) = server.request(&token, "", Some(&draft)).await;
    let message: Message = serde_json::from_value(created).unwrap();
    let mut socket = server.ready_socket(&token).await;
    // No yield on this single-thread runtime between publications.
    for _ in 0..=EVENT_CAPACITY {
        server.realtime.message_created(message.clone());
    }
    assert_close(&mut socket, 1013).await;
}

#[tokio::test]
async fn channel_creation_broadcasts_to_connected_users_only_for_admins() {
    let server = TestServer::start().await;
    let (admin_token, _) = server.user("Admin").await;
    let (member_token, _) = server.user("Member").await;
    let admin_id = auth::session_user(&server.pool, &admin_token)
        .await
        .unwrap()
        .unwrap()
        .id;
    assert!(
        auth::set_role(&server.pool, admin_id, protocol::auth::Role::Admin)
            .await
            .unwrap()
    );
    let mut observer = server.ready_socket(&member_token).await;

    // A member attempt is rejected and produces no broadcast.
    let denied = server
        .app
        .clone()
        .oneshot(
            Request::post("/api/v1/channels")
                .header(header::ORIGIN, ORIGIN)
                .header(header::AUTHORIZATION, format!("Bearer {member_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    serde_json::json!({"name": "Запрещено", "kind": "text"}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    assert!(
        timeout(
            Duration::from_millis(100),
            receive_without_member_events(&mut observer)
        )
        .await
        .is_err()
    );

    // Admin creates a text channel and a voice channel; observer receives both over WebSocket.
    for (name, kind) in [("Новости", "text"), ("Комната 2", "voice")] {
        let response = server
            .app
            .clone()
            .oneshot(
                Request::post("/api/v1/channels")
                    .header(header::ORIGIN, ORIGIN)
                    .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        serde_json::json!({"name": name, "kind": kind}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let created: Channel =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        let WsMessage::Text(frame_text) = receive_without_member_events(&mut observer).await else {
            panic!("expected channel.created event")
        };
        let ServerFrame::ChannelCreated { channel } = serde_json::from_str(&frame_text).unwrap()
        else {
            panic!("expected channel.created event")
        };
        assert_eq!(channel, created);

        // Member PATCH / DELETE are rejected and emit no events.
        let denied_patch = server
            .app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::PATCH)
                    .uri(format!("/api/v1/channels/{}", created.id))
                    .header(header::ORIGIN, ORIGIN)
                    .header(header::AUTHORIZATION, format!("Bearer {member_token}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        serde_json::json!({"name": "Запрещено"}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(denied_patch.status(), StatusCode::FORBIDDEN);
        let denied_delete = server
            .app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::DELETE)
                    .uri(format!("/api/v1/channels/{}", created.id))
                    .header(header::ORIGIN, ORIGIN)
                    .header(header::AUTHORIZATION, format!("Bearer {member_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(denied_delete.status(), StatusCode::FORBIDDEN);
        assert!(
            timeout(
                Duration::from_millis(100),
                receive_without_member_events(&mut observer)
            )
            .await
            .is_err()
        );

        // Admin updates channel and observer receives channel.updated.
        let updated_response = server
            .app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::PATCH)
                    .uri(format!("/api/v1/channels/{}", created.id))
                    .header(header::ORIGIN, ORIGIN)
                    .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        serde_json::json!({"name": format!("{name} обновлён"), "position": 5})
                            .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(updated_response.status(), StatusCode::OK);
        let updated: Channel = serde_json::from_slice(
            &to_bytes(updated_response.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        let WsMessage::Text(update_frame) = receive_without_member_events(&mut observer).await
        else {
            panic!("expected channel.updated event")
        };
        let ServerFrame::ChannelUpdated { channel } = serde_json::from_str(&update_frame).unwrap()
        else {
            panic!("expected channel.updated event")
        };
        assert_eq!(channel, updated);

        // Admin deletes channel and observer receives channel.deleted.
        let deleted_response = server
            .app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::DELETE)
                    .uri(format!("/api/v1/channels/{}", created.id))
                    .header(header::ORIGIN, ORIGIN)
                    .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(deleted_response.status(), StatusCode::NO_CONTENT);
        let WsMessage::Text(delete_frame) = receive_without_member_events(&mut observer).await
        else {
            panic!("expected channel.deleted event")
        };
        let ServerFrame::ChannelDeleted { channel_id } =
            serde_json::from_str(&delete_frame).unwrap()
        else {
            panic!("expected channel.deleted event")
        };
        assert_eq!(channel_id, created.id);
    }
}

#[tokio::test]
async fn read_state_updates_sync_across_own_sessions_without_leaking_to_other_users() {
    let server = TestServer::start().await;
    let (alice_token_1, _) = server.user("Алиса").await;
    let alice_id = auth::session_user(&server.pool, &alice_token_1)
        .await
        .unwrap()
        .unwrap()
        .id;
    let device_code = auth::issue_code(
        &server.pool,
        auth::InviteFor::DeviceLogin { user_id: alice_id },
        5,
    )
    .await
    .unwrap();
    let alice_token_2 = auth::redeem(
        &server.pool,
        protocol::auth::RedeemRequest::DeviceLogin { code: device_code },
    )
    .await
    .unwrap()
    .token;
    let (bob_token, _) = server.user("Боб").await;

    let mut alice_ws_1 = server.ready_socket(&alice_token_1).await;
    let mut alice_ws_2 = server.ready_socket(&alice_token_2).await;
    let mut bob_ws = server.ready_socket(&bob_token).await;

    // Drain initial presence updates caused by sockets connecting.
    async fn drain_presence(ws: &mut Socket) {
        while let Ok(Some(Ok(WsMessage::Text(text)))) =
            timeout(Duration::from_millis(80), ws.next()).await
        {
            let parsed: ServerFrame = serde_json::from_str(&text).unwrap();
            assert!(matches!(
                parsed,
                ServerFrame::PresenceSnapshot { .. } | ServerFrame::MemberUpdated { .. }
            ));
        }
    }
    drain_presence(&mut alice_ws_1).await;
    drain_presence(&mut alice_ws_2).await;
    drain_presence(&mut bob_ws).await;

    // Bob sends a message. Bob receives message.created + read_state.updated; Alice receives only message.created.
    let send_res = server
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri(format!("/api/v1/channels/{}/messages", server.channel))
                .header(header::ORIGIN, ORIGIN)
                .header(header::AUTHORIZATION, format!("Bearer {bob_token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    serde_json::json!({
                        "client_message_id": Uuid::new_v4(),
                        "body": "привет"
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(send_res.status(), StatusCode::CREATED);

    let WsMessage::Text(msg_bob) = receive_without_member_events(&mut bob_ws).await else {
        panic!("expected text frame for bob");
    };
    assert!(matches!(
        serde_json::from_str::<ServerFrame>(&msg_bob).unwrap(),
        ServerFrame::MessageCreated { .. }
    ));
    let WsMessage::Text(rs_bob) = receive_without_member_events(&mut bob_ws).await else {
        panic!("expected read_state.updated for bob");
    };
    assert!(matches!(
        serde_json::from_str::<ServerFrame>(&rs_bob).unwrap(),
        ServerFrame::ReadStateUpdated { read_state }
            if read_state.channel_id == server.channel && read_state.last_read_seq == "1" && read_state.unread_count == 0
    ));

    for ws in [&mut alice_ws_1, &mut alice_ws_2] {
        let WsMessage::Text(msg_alice) = receive_without_member_events(ws).await else {
            panic!("expected message.created for alice");
        };
        assert!(matches!(
            serde_json::from_str::<ServerFrame>(&msg_alice).unwrap(),
            ServerFrame::MessageCreated { .. }
        ));
        // Bob's read_state.updated must NOT leak to Alice.
        assert!(
            timeout(
                Duration::from_millis(100),
                receive_without_member_events(ws)
            )
            .await
            .is_err()
        );
    }

    // Alice marks the channel as read on device 1; BOTH of Alice's sockets receive read_state.updated, Bob does not.
    let mark_res = server
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri(format!("/api/v1/channels/{}/read", server.channel))
                .header(header::ORIGIN, ORIGIN)
                .header(header::AUTHORIZATION, format!("Bearer {alice_token_1}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    serde_json::json!({"last_read_seq": "1"}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(mark_res.status(), StatusCode::OK);

    for ws in [&mut alice_ws_1, &mut alice_ws_2] {
        let WsMessage::Text(rs_alice) = receive_without_member_events(ws).await else {
            panic!("expected read_state.updated for alice");
        };
        assert!(matches!(
            serde_json::from_str::<ServerFrame>(&rs_alice).unwrap(),
            ServerFrame::ReadStateUpdated { read_state }
                if read_state.channel_id == server.channel && read_state.last_read_seq == "1" && read_state.unread_count == 0
        ));
    }
    assert!(
        timeout(
            Duration::from_millis(100),
            receive_without_member_events(&mut bob_ws)
        )
        .await
        .is_err()
    );
}

#[tokio::test]
async fn pre_auth_websocket_per_ip_cap_isolates_attackers_and_releases_on_auth() {
    let server = TestServer::start().await;
    let (token, _) = server.user("Legit").await;

    let ws_for_ip = |ip: &str| {
        let mut req = server.upgrade_request("", &[ORIGIN]);
        req.headers_mut().insert("x-real-ip", ip.parse().unwrap());
        req
    };

    // An attacker IP fills its per-IP pre-auth quota with silent unauthenticated sockets.
    let mut attacker_sockets = Vec::new();
    for _ in 0..MAX_PRE_AUTH_PER_IP {
        let (socket, _) = connect_async(ws_for_ip("203.0.113.10")).await.unwrap();
        attacker_sockets.push(socket);
    }

    // Additional pre-auth sockets from the same attacker IP are rejected with 503.
    let overflow = connect_async(ws_for_ip("203.0.113.10")).await.unwrap_err();
    assert!(matches!(
        overflow,
        WsError::Http(response) if response.status() == StatusCode::SERVICE_UNAVAILABLE
    ));

    // A legitimate user on another IP still connects cleanly and releases its pre-auth slot upon auth,
    // allowing more authenticated sockets than MAX_PRE_AUTH_PER_IP from the same IP.
    let mut legit_sockets = Vec::new();
    for _ in 0..=MAX_PRE_AUTH_PER_IP {
        let (mut socket, _) = connect_async(ws_for_ip("203.0.113.20")).await.unwrap();
        frame(
            &mut socket,
            ClientFrame::Auth {
                token: token.clone(),
            },
        )
        .await;
        assert!(matches!(event(&mut socket).await, ServerFrame::Ready));
        let _ = presence(&mut socket).await;
        assert!(matches!(
            event(&mut socket).await,
            ServerFrame::ActivitySnapshot { .. }
        ));
        legit_sockets.push(socket);
    }
    assert_eq!(legit_sockets.len(), MAX_PRE_AUTH_PER_IP + 1);
    drop(attacker_sockets);
    drop(legit_sockets);
}

async fn manage(
    server: &TestServer,
    token: &str,
    action: serde_json::Value,
    status: StatusCode,
) -> serde_json::Value {
    let request = Request::builder()
        .method(if action.is_null() { "GET" } else { "POST" })
        .uri("/api/v1/admin")
        .header(header::ORIGIN, ORIGIN)
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(action.to_string()))
        .unwrap();
    let response = server.app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), status);
    serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap()).unwrap()
}

async fn account(server: &TestServer, token: &str) -> Uuid {
    auth::session_user(&server.pool, token)
        .await
        .unwrap()
        .unwrap()
        .id
}

#[tokio::test]
async fn founder_protection_and_live_demotion_are_enforced_by_http_and_ws() {
    use protocol::auth::Role;
    use serde_json::json;
    let server = TestServer::start().await;
    let (owner, owner_session) = server.user("Owner").await;
    let (admin, _) = server.user("Admin").await;
    let founder = account(&server, &owner).await;
    let user = account(&server, &admin).await;
    auth::set_role(&server.pool, founder, Role::Founder)
        .await
        .unwrap();
    let ok = StatusCode::OK;
    let denied = StatusCode::FORBIDDEN;
    manage(&server, &admin, json!(null), denied).await;
    manage(
        &server,
        &owner,
        json!({"action":"set_role","user_id":user,"role":"admin"}),
        ok,
    )
    .await;
    let mut socket = server.ready_socket(&admin).await;
    let login = json!({"action":"login_code","user_id":founder,"ttl_minutes":5});
    manage(&server, &owner, login.clone(), ok).await;
    let snapshot = manage(&server, &owner, json!(null), ok).await;
    let code = snapshot["tokens"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["kind"] == "device_login")
        .unwrap();
    let visible = manage(&server, &admin, json!(null), ok).await;
    assert!(
        visible["tokens"]
            .as_array()
            .unwrap()
            .iter()
            .all(|t| t["user_id"] != json!(founder))
    );
    for action in [
        login,
        json!({"action":"delete_user","user_id":founder}),
        json!({"action":"disconnect","user_id":founder}),
        json!({"action":"revoke_session","id":owner_session}),
        json!({"action":"revoke_code","id":code["id"]}),
        json!({"action":"edit_user","user_id":founder,"display_name":"new","bio":"","status":""}),
        json!({"action":"set_role","user_id":user,"role":"member"}),
        json!({"action":"create_user","nickname":"new","display_name":"","bio":"","status":"","role":"admin"}),
    ] {
        manage(&server, &admin, action, denied).await;
    }
    manage(
        &server,
        &owner,
        json!({"action":"delete_user","user_id":founder}),
        denied,
    )
    .await;
    manage(
        &server,
        &owner,
        json!({"action":"set_role","user_id":founder,"role":"member"}),
        denied,
    )
    .await;
    manage(
        &server,
        &owner,
        json!({"action":"set_role","user_id":user,"role":"member"}),
        ok,
    )
    .await;
    manage(&server, &admin, json!(null), denied).await;
    timeout(Duration::from_secs(2), async {
        loop {
            if let ServerFrame::MemberUpdated {
                profile: Some(p), ..
            } = event(&mut socket).await
                && p.user.id == user
                && p.role == Role::Member
            {
                break;
            }
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn admin_codes_are_one_time_and_revocations_close_only_the_intended_connections() {
    use protocol::auth::Role;
    use serde_json::json;
    let server = TestServer::start().await;
    let (admin, _) = server.user("Admin").await;
    let (member, session) = server.user("Reader").await;
    let user = account(&server, &member).await;
    auth::set_role(&server.pool, account(&server, &admin).await, Role::Admin)
        .await
        .unwrap();
    let ok = StatusCode::OK;
    let invite = manage(
        &server,
        &admin,
        json!({"action":"invite","uses":1,"ttl_minutes":5}),
        ok,
    )
    .await;
    let listing = manage(&server, &admin, json!(null), ok).await;
    let code = invite["secret"].as_str().unwrap();
    assert!(!listing.to_string().contains(code));
    let entry = listing["tokens"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["kind"] == "registration" && t["status"] == "active")
        .unwrap();
    manage(
        &server,
        &admin,
        json!({"action":"revoke_code","id":entry["id"]}),
        ok,
    )
    .await;
    assert!(matches!(
        auth::redeem(
            &server.pool,
            RedeemRequest::Registration {
                code: code.into(),
                nickname: "guest".into(),
                display_name: None,
                status: None,
                bio: None,
                avatar_png: None
            }
        )
        .await,
        Err(auth::RedeemError::InvalidCode)
    ));
    let login = json!({"action":"login_code","user_id":user,"ttl_minutes":5});
    let result = manage(&server, &admin, login.clone(), ok).await;
    let request = || RedeemRequest::DeviceLogin {
        code: result["secret"].as_str().unwrap().into(),
    };
    let second = auth::redeem(&server.pool, request()).await.unwrap().token;
    assert!(auth::redeem(&server.pool, request()).await.is_err());
    let mut first_ws = server.ready_socket(&member).await;
    let mut second_ws = server.ready_socket(&second).await;
    manage(
        &server,
        &admin,
        json!({"action":"revoke_session","id":session}),
        ok,
    )
    .await;
    timeout(
        Duration::from_secs(2),
        assert_close(&mut first_ws, SESSION_CLOSED),
    )
    .await
    .unwrap();
    assert!(
        auth::session_user(&server.pool, &member)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(account(&server, &second).await, user);
    let unused = manage(&server, &admin, login, ok).await;
    manage(
        &server,
        &admin,
        json!({"action":"delete_user","user_id":user}),
        ok,
    )
    .await;
    timeout(
        Duration::from_secs(2),
        assert_close(&mut second_ws, SESSION_CLOSED),
    )
    .await
    .unwrap();
    assert!(
        auth::session_user(&server.pool, &second)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        auth::redeem(
            &server.pool,
            RedeemRequest::DeviceLogin {
                code: unused["secret"].as_str().unwrap().into()
            }
        )
        .await
        .is_err()
    );
    assert!(profiles::get(&server.pool, user).await.unwrap().is_none());
    assert!(
        auth::issue_code(
            &server.pool,
            auth::InviteFor::DeviceLogin { user_id: user },
            5
        )
        .await
        .is_err()
    );
}

#[tokio::test]
async fn founder_creates_and_edits_normalized_profiles_and_disconnects_all_sessions() {
    use protocol::auth::Role;
    use serde_json::json;
    let server = TestServer::start().await;
    let (owner, _) = server.user("Owner").await;
    auth::set_role(&server.pool, account(&server, &owner).await, Role::Founder)
        .await
        .unwrap();
    let ok = StatusCode::OK;
    let create = |nick: &str, role: &str| json!({"action":"create_user","nickname":nick,"role":role,"display_name":"","bio":"","status":""});
    manage(
        &server,
        &owner,
        create("aa", "member"),
        StatusCode::BAD_REQUEST,
    )
    .await;
    manage(
        &server,
        &owner,
        create("new", "founder"),
        StatusCode::FORBIDDEN,
    )
    .await;
    manage(&server, &owner, create("New", "admin"), ok).await;
    manage(
        &server,
        &owner,
        create("new", "member"),
        StatusCode::CONFLICT,
    )
    .await;
    let user = auth::users(&server.pool)
        .await
        .unwrap()
        .into_iter()
        .find(|p| p.nickname == "new")
        .unwrap();
    assert_eq!(user.role, Role::Admin);
    let id = user.user.id;
    manage(&server,&owner,json!({"action":"edit_user","user_id":id,"display_name":"New name","status":"Online","bio":"Bio"}),ok).await;
    assert_eq!(
        profiles::get(&server.pool, id)
            .await
            .unwrap()
            .unwrap()
            .user
            .display_name,
        "New name"
    );
    let mut sockets = Vec::new();
    for _ in 0..2 {
        let code = auth::issue_code(
            &server.pool,
            auth::InviteFor::DeviceLogin { user_id: id },
            5,
        )
        .await
        .unwrap();
        let token = auth::redeem(&server.pool, RedeemRequest::DeviceLogin { code })
            .await
            .unwrap()
            .token;
        sockets.push(server.ready_socket(&token).await);
    }
    manage(
        &server,
        &owner,
        json!({"action":"disconnect","user_id":id}),
        ok,
    )
    .await;
    for socket in &mut sockets {
        timeout(Duration::from_secs(2), assert_close(socket, SESSION_CLOSED))
            .await
            .unwrap();
    }
}

async fn next_typing_event(socket: &mut Socket) -> ServerFrame {
    loop {
        match event(socket).await {
            frame @ (ServerFrame::TypingStarted { .. } | ServerFrame::TypingStopped { .. }) => {
                return frame;
            }
            ServerFrame::MemberUpdated { .. } | ServerFrame::PresenceSnapshot { .. } => {}
            other => panic!("expected typing frame, got {other:?}"),
        }
    }
}

async fn expect_no_typing(socket: &mut Socket, wait: Duration) {
    let result = timeout(wait, async {
        loop {
            match event(socket).await {
                frame @ (ServerFrame::TypingStarted { .. } | ServerFrame::TypingStopped { .. }) => {
                    return frame;
                }
                ServerFrame::MemberUpdated { .. } | ServerFrame::PresenceSnapshot { .. } => {}
                _ => {}
            }
        }
    })
    .await;
    assert!(
        result.is_err(),
        "unexpected typing frame: {:?}",
        result.unwrap()
    );
}

#[tokio::test]
async fn typing_broadcasts_for_invisible_sender_sends_initial_state_and_expires_by_ttl() {
    let server = TestServer::start_with_typing_ttl(Duration::from_millis(250)).await;
    let (alice, _) = server.user("Alice").await;
    let (bob, _) = server.user("Bob").await;
    let alice_id = account(&server, &alice).await;
    let mut alice_ws = server.ready_socket(&alice).await;
    let mut bob_ws = server.ready_socket(&bob).await;

    frame(
        &mut alice_ws,
        ClientFrame::SetActivityMode {
            mode: ActivityMode::Invisible,
        },
    )
    .await;
    frame(
        &mut alice_ws,
        ClientFrame::TypingStart {
            channel_id: server.channel,
        },
    )
    .await;

    // Sender never receives its own typing event.
    expect_no_typing(&mut alice_ws, Duration::from_millis(60)).await;

    // Invisible sender is still visible as typing to other users.
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut bob_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStarted {
            channel_id,
            user_id,
            expires_in_ms,
        } if channel_id == server.channel && user_id == alice_id && expires_in_ms > 0
    ));

    // A newly connecting client receives the active typing entry right after ready + presence.
    let (charlie, _) = server.user("Charlie").await;
    let mut charlie_ws = server.ready_socket(&charlie).await;
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut charlie_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStarted {
            channel_id,
            user_id,
            expires_in_ms,
        } if channel_id == server.channel && user_id == alice_id && expires_in_ms > 0
    ));

    // Automatic TTL expiry sends typing.stopped.
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut bob_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStopped {
            channel_id,
            user_id,
        } if channel_id == server.channel && user_id == alice_id
    ));
}

#[tokio::test]
async fn typing_stops_on_stop_message_send_disconnect_and_channel_delete_not_pin() {
    let server = TestServer::start().await;
    let (admin, _) = server.user("Admin").await;
    let (alice, _) = server.user("Alice").await;
    let (bob, _) = server.user("Bob").await;
    let admin_id = account(&server, &admin).await;
    let alice_id = account(&server, &alice).await;
    auth::set_role(&server.pool, admin_id, protocol::auth::Role::Admin)
        .await
        .unwrap();

    let mut alice_ws = server.ready_socket(&alice).await;
    let mut bob_ws = server.ready_socket(&bob).await;

    // 1) Explicit typing.stop.
    frame(
        &mut alice_ws,
        ClientFrame::TypingStart {
            channel_id: server.channel,
        },
    )
    .await;
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut bob_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStarted { user_id, .. } if user_id == alice_id
    ));
    frame(
        &mut alice_ws,
        ClientFrame::TypingStop {
            channel_id: server.channel,
        },
    )
    .await;
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut bob_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStopped { channel_id, user_id }
            if channel_id == server.channel && user_id == alice_id
    ));

    // 2) Normal message clears typing, while pin_notice does not.
    frame(
        &mut alice_ws,
        ClientFrame::TypingStart {
            channel_id: server.channel,
        },
    )
    .await;
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut bob_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStarted { user_id, .. } if user_id == alice_id
    ));
    let message_req = SendMessageRequest {
        client_message_id: Uuid::new_v4(),
        body: "Привет!".into(),
        reply_to_id: None,
        images: None,
    };
    let (status, created) = server.request(&alice, "", Some(&message_req)).await;
    assert_eq!(status, StatusCode::CREATED);
    let message_id: Uuid = created["id"].as_str().unwrap().parse().unwrap();
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut bob_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStopped { channel_id, user_id }
            if channel_id == server.channel && user_id == alice_id
    ));
    // Drain message.created + read_state if any.
    let _ = timeout(Duration::from_millis(100), async {
        loop {
            let _ = event(&mut bob_ws).await;
        }
    })
    .await;

    // Alice starts typing again; pinning a message (pin_notice) must NOT stop Alice's typing.
    frame(
        &mut alice_ws,
        ClientFrame::TypingStart {
            channel_id: server.channel,
        },
    )
    .await;
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut bob_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStarted { user_id, .. } if user_id == alice_id
    ));
    let pin_request = Request::builder()
        .method(Method::POST)
        .uri(format!(
            "/api/v1/channels/{}/messages/{message_id}/pin",
            server.channel
        ))
        .header(header::ORIGIN, ORIGIN)
        .header(header::AUTHORIZATION, format!("Bearer {alice}"))
        .body(Body::empty())
        .unwrap();
    let pin_response = server.app.clone().oneshot(pin_request).await.unwrap();
    assert_eq!(pin_response.status(), StatusCode::OK);
    expect_no_typing(&mut bob_ws, Duration::from_millis(150)).await;

    // 3) WS disconnect clears typing.
    alice_ws.close(None).await.unwrap();
    drop(alice_ws);
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut bob_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStopped { channel_id, user_id }
            if channel_id == server.channel && user_id == alice_id
    ));

    // 4) Channel deletion clears typing.
    let extra_channel = channels::create(
        &server.pool,
        &admin,
        CreateChannelRequest {
            name: "Временный".into(),
            kind: ChannelKind::Text,
        },
    )
    .await
    .unwrap();
    let mut alice_ws = server.ready_socket(&alice).await;
    frame(
        &mut alice_ws,
        ClientFrame::TypingStart {
            channel_id: extra_channel.id,
        },
    )
    .await;
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut bob_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStarted { channel_id, user_id, .. }
            if channel_id == extra_channel.id && user_id == alice_id
    ));
    let delete_request = Request::builder()
        .method(Method::DELETE)
        .uri(format!("/api/v1/channels/{}", extra_channel.id))
        .header(header::ORIGIN, ORIGIN)
        .header(header::AUTHORIZATION, format!("Bearer {admin}"))
        .body(Body::empty())
        .unwrap();
    let delete_response = server.app.clone().oneshot(delete_request).await.unwrap();
    assert_eq!(delete_response.status(), StatusCode::NO_CONTENT);
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut bob_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStopped { channel_id, user_id }
            if channel_id == extra_channel.id && user_id == alice_id
    ));
}

#[tokio::test]
async fn typing_handles_multiple_sessions_channel_switch_and_invalid_channels() {
    let server = TestServer::start().await;
    let (admin, _) = server.user("Admin").await;
    let (alice, _) = server.user("Alice").await;
    let (bob, _) = server.user("Bob").await;
    let admin_id = account(&server, &admin).await;
    let alice_id = account(&server, &alice).await;
    auth::set_role(&server.pool, admin_id, protocol::auth::Role::Admin)
        .await
        .unwrap();

    let second_text = channels::create(
        &server.pool,
        &admin,
        CreateChannelRequest {
            name: "Второй".into(),
            kind: ChannelKind::Text,
        },
    )
    .await
    .unwrap();
    let voice_channel = channels::list(&server.pool)
        .await
        .unwrap()
        .into_iter()
        .find(|channel| channel.kind == ChannelKind::Voice)
        .unwrap();

    let code = auth::issue_code(
        &server.pool,
        auth::InviteFor::DeviceLogin { user_id: alice_id },
        5,
    )
    .await
    .unwrap();
    let alice_second_token = auth::redeem(&server.pool, RedeemRequest::DeviceLogin { code })
        .await
        .unwrap()
        .token;

    let mut alice_ws_1 = server.ready_socket(&alice).await;
    let mut alice_ws_2 = server.ready_socket(&alice_second_token).await;
    let mut bob_ws = server.ready_socket(&bob).await;

    // Invalid and voice channels are safely ignored without closing WS.
    frame(
        &mut alice_ws_1,
        ClientFrame::TypingStart {
            channel_id: Uuid::new_v4(),
        },
    )
    .await;
    frame(
        &mut alice_ws_1,
        ClientFrame::TypingStart {
            channel_id: voice_channel.id,
        },
    )
    .await;
    expect_no_typing(&mut bob_ws, Duration::from_millis(120)).await;

    // Both sessions start typing in the same channel; closing session 1 keeps session 2 active.
    frame(
        &mut alice_ws_1,
        ClientFrame::TypingStart {
            channel_id: server.channel,
        },
    )
    .await;
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut bob_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStarted { channel_id, user_id, .. }
            if channel_id == server.channel && user_id == alice_id
    ));
    frame(
        &mut alice_ws_2,
        ClientFrame::TypingStart {
            channel_id: server.channel,
        },
    )
    .await;
    timeout(Duration::from_secs(2), async {
        while server
            .realtime
            .typing_session_count(server.channel, alice_id)
            < 2
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    alice_ws_1.close(None).await.unwrap();
    drop(alice_ws_1);
    expect_no_typing(&mut bob_ws, Duration::from_millis(150)).await;

    // Switching session 2 to a second text channel emits stopped for old and started for new.
    frame(
        &mut alice_ws_2,
        ClientFrame::TypingStart {
            channel_id: second_text.id,
        },
    )
    .await;
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut bob_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStopped { channel_id, user_id }
            if channel_id == server.channel && user_id == alice_id
    ));
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut bob_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStarted { channel_id, user_id, .. }
            if channel_id == second_text.id && user_id == alice_id
    ));

    // Closing the last active session stops typing in the second channel.
    alice_ws_2.close(None).await.unwrap();
    drop(alice_ws_2);
    assert!(matches!(
        timeout(Duration::from_secs(2), next_typing_event(&mut bob_ws))
            .await
            .unwrap(),
        ServerFrame::TypingStopped { channel_id, user_id }
            if channel_id == second_text.id && user_id == alice_id
    ));
}
