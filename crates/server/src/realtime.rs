use crate::auth;
use axum::{
    extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade, close_code},
    response::Response,
};
use protocol::{
    messages::Message as ChatMessage,
    realtime::{ClientFrame, HEARTBEAT_SECONDS, PROTOCOL_CLOSED, SESSION_CLOSED, ServerFrame},
    voice::VoiceSnapshot,
};
use sqlx::SqlitePool;
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::{Semaphore, broadcast, watch},
    time::{Instant, MissedTickBehavior, interval_at, timeout},
};

const MAX_CONNECTIONS: usize = 64;
pub(crate) const EVENT_CAPACITY: usize = 128;
const MAX_INCOMING_BYTES: usize = 1024;
const AUTH_DEADLINE: Duration = Duration::from_secs(5);
const IO_DEADLINE: Duration = Duration::from_secs(3);
const HEARTBEAT: Duration = Duration::from_secs(HEARTBEAT_SECONDS);

#[derive(Clone)]
pub(crate) struct Realtime {
    events: broadcast::Sender<Utf8Bytes>,
    connections: Arc<Semaphore>,
    voice: Option<watch::Receiver<VoiceSnapshot>>,
}

impl Default for Realtime {
    fn default() -> Self {
        Self {
            events: broadcast::channel(EVENT_CAPACITY).0,
            connections: Arc::new(Semaphore::new(MAX_CONNECTIONS)),
            voice: None,
        }
    }
}

impl Realtime {
    pub(crate) fn with_voice(voice: watch::Receiver<VoiceSnapshot>) -> Self {
        Self {
            voice: Some(voice),
            ..Self::default()
        }
    }

    pub(crate) fn upgrade(&self, upgrade: WebSocketUpgrade, pool: SqlitePool) -> Option<Response> {
        let permit = self.connections.clone().try_acquire_owned().ok()?;
        let events = self.events.clone();
        let voice = self.voice.clone();
        Some(
            upgrade
                .max_frame_size(MAX_INCOMING_BYTES)
                .max_message_size(MAX_INCOMING_BYTES)
                .write_buffer_size(0)
                .max_write_buffer_size(64 * 1024)
                .on_upgrade(move |socket| async move {
                    let _permit = permit;
                    serve(socket, pool, events, voice).await;
                }),
        )
    }

    pub(crate) fn message_created(&self, message: ChatMessage) {
        if self.events.receiver_count() > 0 {
            let _ = self
                .events
                .send(encode(&ServerFrame::MessageCreated { message }));
        }
    }
}

async fn serve(
    mut socket: WebSocket,
    pool: SqlitePool,
    events: broadcast::Sender<Utf8Bytes>,
    mut voice: Option<watch::Receiver<VoiceSnapshot>>,
) {
    let token = match timeout(AUTH_DEADLINE, socket.recv()).await {
        Ok(Some(Ok(Message::Text(text)))) => match serde_json::from_str(&text) {
            Ok(ClientFrame::Auth { token }) => token,
            _ => return close(&mut socket, PROTOCOL_CLOSED).await,
        },
        Ok(Some(Ok(Message::Close(_))) | None) => return,
        _ => return close(&mut socket, PROTOCOL_CLOSED).await,
    };
    if let Err(code) = check_session(&pool, &token).await {
        return close(&mut socket, code).await;
    }

    // Register the subscription before the client can start taking its REST snapshot.
    let mut subscription = events.subscribe();
    if !send(&mut socket, Message::Text(encode(&ServerFrame::Ready))).await {
        return;
    }
    if let Some(voice) = &mut voice {
        let snapshot = voice.borrow_and_update().clone();
        if !send_voice(&mut socket, snapshot).await {
            return;
        }
    }
    let mut heartbeat = interval_at(Instant::now() + HEARTBEAT, HEARTBEAT);
    heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut counter = 0_u64;
    let mut pending_pong = None;
    let code = loop {
        tokio::select! {
            biased;
            _ = heartbeat.tick() => {
                if let Err(code) = check_session(&pool, &token).await {
                    break code;
                }
                if pending_pong.is_some() {
                    break close_code::AWAY;
                }
                counter += 1;
                let id = counter.to_string();
                pending_pong = Some(id.clone());
                if !send(&mut socket, Message::Text(encode(&ServerFrame::Ping { id }))).await {
                    return;
                }
            }
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(text))) => match serde_json::from_str(&text) {
                    Ok(ClientFrame::Pong { id }) if pending_pong.as_ref() == Some(&id) => {
                        pending_pong = None;
                    }
                    _ => break PROTOCOL_CLOSED,
                },
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                Some(Ok(Message::Binary(_))) => break PROTOCOL_CLOSED,
                Some(Ok(Message::Close(_)) | Err(_)) | None => return,
            },
            event = subscription.recv() => match event {
                Ok(text) => {
                    if !send(&mut socket, Message::Text(text)).await {
                        return;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => break close_code::AGAIN,
                Err(broadcast::error::RecvError::Closed) => return,
            },
            snapshot = next_snapshot(&mut voice) => {
                if let Some(snapshot) = snapshot {
                    if !send_voice(&mut socket, snapshot).await {
                        return;
                    }
                } else {
                    voice = None;
                }
            }
        }
    };
    close(&mut socket, code).await;
}

async fn next_snapshot(
    voice: &mut Option<watch::Receiver<VoiceSnapshot>>,
) -> Option<VoiceSnapshot> {
    let Some(voice) = voice else {
        return std::future::pending().await;
    };
    voice.changed().await.ok()?;
    Some(voice.borrow_and_update().clone())
}

async fn send_voice(socket: &mut WebSocket, snapshot: VoiceSnapshot) -> bool {
    send(
        socket,
        Message::Text(encode(&ServerFrame::VoiceSnapshot { snapshot })),
    )
    .await
}

async fn check_session(pool: &SqlitePool, token: &str) -> Result<(), u16> {
    match timeout(IO_DEADLINE, auth::session_user(pool, token)).await {
        Ok(Ok(Some(_))) => Ok(()),
        Ok(Ok(None)) => Err(SESSION_CLOSED),
        Ok(Err(error)) => {
            tracing::error!(%error, "websocket session check failed");
            Err(close_code::ERROR)
        }
        Err(_) => Err(close_code::AGAIN),
    }
}

fn encode(frame: &ServerFrame) -> Utf8Bytes {
    serde_json::to_string(frame)
        .expect("server frames contain only JSON-serializable fields")
        .into()
}

async fn send(socket: &mut WebSocket, message: Message) -> bool {
    matches!(timeout(IO_DEADLINE, socket.send(message)).await, Ok(Ok(())))
}

async fn close(socket: &mut WebSocket, code: u16) {
    send(
        socket,
        Message::Close(Some(CloseFrame {
            code,
            reason: "".into(),
        })),
    )
    .await;
}
