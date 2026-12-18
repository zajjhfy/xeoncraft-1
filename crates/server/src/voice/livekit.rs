use crate::now_ms;
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::{StreamExt, TryStreamExt, stream};
use hmac::{Hmac, Mac};
use reqwest::{Client, Url, redirect::Policy};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Sha256;
use std::{collections::HashMap, sync::Arc, time::Duration};
use uuid::Uuid;

#[derive(Clone)]
pub(super) struct LiveKit {
    endpoint: Url,
    client: Client,
    key: Arc<str>,
    secret: Arc<str>,
}

#[derive(Deserialize)]
struct Rooms {
    #[serde(default)]
    rooms: Vec<Room>,
}

#[derive(Deserialize)]
struct Room {
    name: String,
}

#[derive(Deserialize)]
struct Participants {
    #[serde(default)]
    participants: Vec<Participant>,
}

#[derive(Deserialize)]
struct Participant {
    identity: String,
    state: String,
}

impl LiveKit {
    pub(super) fn new(url: &str, key: String, secret: String) -> Result<Self> {
        let endpoint = Url::parse(url)?;
        ensure!(
            endpoint.scheme() == "http"
                && endpoint.host_str().is_some()
                && endpoint.path() == "/"
                && endpoint.username().is_empty()
                && endpoint.password().is_none()
                && endpoint.query().is_none()
                && endpoint.fragment().is_none(),
            "LiveKit RoomService requires an internal HTTP origin"
        );
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(2))
            .build()?;
        Ok(Self {
            endpoint,
            client,
            key: key.into(),
            secret: secret.into(),
        })
    }

    pub(super) fn join(
        &self,
        channel: Uuid,
        session: Uuid,
        user: Uuid,
        name: String,
        now: i64,
        ttl: i64,
    ) -> String {
        self.sign(json!({
            "iss": &*self.key, "sub": session, "name": name, "nbf": now, "exp": now + ttl,
            "metadata": user.to_string(),
            "video": {
                "room": channel, "roomJoin": true, "canSubscribe": true, "canPublish": true,
                "canPublishSources": ["microphone"], "canPublishData": false,
                "canUpdateOwnMetadata": false
            }
        }))
    }

    pub(super) async fn connected_sessions(
        &self,
        channels: &[Uuid],
    ) -> Result<HashMap<Uuid, Vec<Uuid>>> {
        if channels.is_empty() {
            return Ok(HashMap::new());
        }
        let rooms: Rooms = self
            .call(
                "ListRooms",
                &json!({ "names": channels }),
                json!({ "roomList": true }),
            )
            .await?;
        let streams = stream::iter(
            rooms
                .rooms
                .into_iter()
                .filter_map(|room| {
                    let id = Uuid::parse_str(&room.name).ok()?;
                    (id.to_string() == room.name && channels.contains(&id)).then_some(id)
                })
                .map(|channel| async move {
                    let result: Participants = self
                        .call(
                            "ListParticipants",
                            &json!({ "room": channel }),
                            json!({ "room": channel, "roomAdmin": true }),
                        )
                        .await?;
                    let sessions = result
                        .participants
                        .into_iter()
                        .filter(|participant| participant.state == "ACTIVE")
                        .filter_map(|participant| Uuid::parse_str(&participant.identity).ok())
                        .collect::<Vec<_>>();
                    Ok::<_, anyhow::Error>((channel, sessions))
                }),
        );
        streams.buffer_unordered(4).try_collect().await
    }

    pub(super) async fn delete_room(&self, channel: Uuid) -> Result<()> {
        let _: Value = self
            .call(
                "DeleteRoom",
                &json!({ "room": channel }),
                json!({ "roomCreate": true }),
            )
            .await?;
        Ok(())
    }

    async fn call<T: DeserializeOwned>(
        &self,
        method: &str,
        body: &impl Serialize,
        grant: Value,
    ) -> Result<T> {
        let endpoint = self
            .endpoint
            .join(&format!("/twirp/livekit.RoomService/{method}"))?;
        let now = now_ms() / 1000;
        let token = self.sign(json!({
            "iss": &*self.key, "sub": "xeoncraft-room-service", "nbf": now, "exp": now + 30,
            "video": grant
        }));
        let response = self
            .client
            .post(endpoint)
            .bearer_auth(token)
            .json(body)
            .send()
            .await?;
        ensure!(
            response.status() == reqwest::StatusCode::OK,
            "RoomService request failed"
        );
        Ok(response.json().await?)
    }

    fn sign(&self, claims: Value) -> String {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
        let body = URL_SAFE_NO_PAD.encode(claims.to_string());
        let input = format!("{header}.{body}");
        let mut mac = Hmac::<Sha256>::new_from_slice(self.secret.as_bytes())
            .expect("HMAC supports arbitrary key lengths");
        mac.update(input.as_bytes());
        format!(
            "{input}.{}",
            URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
        )
    }
}
