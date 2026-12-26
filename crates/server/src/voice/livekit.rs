use crate::now_ms;
use anyhow::{Context, Result, ensure};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use futures_util::{StreamExt, TryStreamExt, stream};
use hmac::{Hmac, Mac};
use reqwest::{Client, Url, redirect::Policy};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Arc, time::Duration};
use uuid::Uuid;

pub(super) fn screen_identity(session: Uuid) -> String {
    format!("screen:{session}")
}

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
    #[serde(default)]
    tracks: Vec<PublishedTrack>,
    #[serde(default)]
    attributes: HashMap<String, String>,
}

#[derive(Deserialize)]
struct PublishedTrack {
    #[serde(default)]
    source: String,
    #[serde(default)]
    muted: bool,
}

pub(super) struct VoiceSession {
    pub id: Uuid,
    pub screen_only: bool,
    pub microphone_muted: bool,
    pub deafened: bool,
    pub screen_sharing: bool,
    pub screen_share_audio: bool,
}

const DEAFENED_ATTRIBUTE: &str = "xeoncraft.deafened";

#[derive(Deserialize)]
struct WebhookClaims {
    iss: String,
    exp: i64,
    nbf: Option<i64>,
    sha256: String,
}

#[derive(Deserialize)]
struct WebhookEvent {
    event: String,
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
                "canPublishSources": ["microphone", "screen_share", "screen_share_audio"],
                "canPublishData": false, "canUpdateOwnMetadata": false
            }
        }))
    }

    pub(super) fn join_screen(
        &self,
        channel: Uuid,
        session: Uuid,
        user: Uuid,
        name: String,
        now: i64,
        ttl: i64,
    ) -> String {
        self.sign(json!({
            "iss": &*self.key, "sub": screen_identity(session), "name": name,
            "nbf": now, "exp": now + ttl, "metadata": user.to_string(),
            "video": {
                "room": channel, "roomJoin": true, "canSubscribe": false, "canPublish": true,
                "canPublishSources": ["screen_share", "screen_share_audio"],
                "canPublishData": false, "canUpdateOwnMetadata": false
            }
        }))
    }

    pub(super) async fn has_voice_participant(&self, channel: Uuid, session: Uuid) -> Result<bool> {
        let participants = self.participants(channel).await?;
        Ok(participants.participants.iter().any(|participant| {
            participant.identity == session.to_string() && participant.state == "ACTIVE"
        }))
    }

    pub(super) fn is_presence_event(&self, token: &str, body: &[u8]) -> Result<bool> {
        let (input, signature) = token
            .rsplit_once('.')
            .context("missing webhook signature")?;
        let (header, claims) = input.split_once('.').context("missing webhook claims")?;
        let header: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(header)?)?;
        ensure!(header["alg"] == "HS256", "invalid webhook algorithm");
        let mut mac = Hmac::<Sha256>::new_from_slice(self.secret.as_bytes())
            .expect("HMAC supports arbitrary key lengths");
        mac.update(input.as_bytes());
        ensure!(
            mac.verify_slice(&URL_SAFE_NO_PAD.decode(signature)?)
                .is_ok(),
            "invalid webhook signature"
        );

        let claims: WebhookClaims = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims)?)?;
        let now = now_ms() / 1000;
        ensure!(
            claims.iss == *self.key && claims.exp > now && claims.nbf.is_none_or(|nbf| nbf <= now),
            "invalid webhook issuer or validity period"
        );
        ensure!(
            claims.sha256 == STANDARD.encode(Sha256::digest(body)),
            "invalid webhook body"
        );
        let event: WebhookEvent = serde_json::from_slice(body)?;
        Ok(matches!(
            event.event.as_str(),
            "participant_joined" | "participant_left"
        ))
    }

    async fn participants(&self, channel: Uuid) -> Result<Participants> {
        self.call(
            "ListParticipants",
            &json!({ "room": channel }),
            json!({ "room": channel, "roomAdmin": true }),
        )
        .await
    }

    pub(super) async fn connected_sessions(
        &self,
        channels: &[Uuid],
    ) -> Result<HashMap<Uuid, Vec<VoiceSession>>> {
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
                    let result = self.participants(channel).await?;
                    let sessions = result
                        .participants
                        .into_iter()
                        .filter(|participant| participant.state == "ACTIVE")
                        .filter_map(|participant| {
                            let screen = participant.identity.strip_prefix("screen:");
                            let id =
                                Uuid::parse_str(screen.unwrap_or(&participant.identity)).ok()?;
                            let mut microphones = participant
                                .tracks
                                .iter()
                                .filter(|track| track.source == "MICROPHONE")
                                .peekable();
                            let screen_sharing = participant
                                .tracks
                                .iter()
                                .any(|track| track.source == "SCREEN_SHARE" && !track.muted);
                            let screen_share_audio = participant
                                .tracks
                                .iter()
                                .any(|track| track.source == "SCREEN_SHARE_AUDIO" && !track.muted);
                            Some(VoiceSession {
                                id,
                                screen_only: screen.is_some(),
                                microphone_muted: microphones.peek().is_some()
                                    && microphones.all(|track| track.muted),
                                deafened: participant
                                    .attributes
                                    .get(DEAFENED_ATTRIBUTE)
                                    .is_some_and(|value| value == "true"),
                                screen_sharing,
                                screen_share_audio,
                            })
                        })
                        .collect::<Vec<_>>();
                    Ok::<_, anyhow::Error>((channel, sessions))
                }),
        );
        streams.buffer_unordered(4).try_collect().await
    }

    pub(super) async fn set_deafened(
        &self,
        channel: Uuid,
        session: Uuid,
        deafened: bool,
    ) -> Result<()> {
        let value = if deafened { "true" } else { "" };
        let _: Value = self
            .call(
                "UpdateParticipant",
                &json!({
                    "room": channel,
                    "identity": session,
                    "attributes": { (DEAFENED_ATTRIBUTE): value },
                }),
                json!({ "room": channel, "roomAdmin": true }),
            )
            .await?;
        Ok(())
    }

    pub(super) async fn rooms_with_participant(
        &self,
        channels: &[Uuid],
        session: Uuid,
    ) -> Result<Vec<Uuid>> {
        if channels.is_empty() {
            return Ok(Vec::new());
        }
        let rooms: Rooms = self
            .call(
                "ListRooms",
                &json!({ "names": channels }),
                json!({ "roomList": true }),
            )
            .await?;
        let targets = [session.to_string(), screen_identity(session)];
        let streams = stream::iter(
            rooms
                .rooms
                .into_iter()
                .filter_map(|room| {
                    let id = Uuid::parse_str(&room.name).ok()?;
                    (id.to_string() == room.name && channels.contains(&id)).then_some(id)
                })
                .map(|channel| {
                    let targets = &targets;
                    async move {
                        let result = self.participants(channel).await?;
                        let present = result
                            .participants
                            .into_iter()
                            .any(|participant| targets.contains(&participant.identity));
                        Ok::<_, anyhow::Error>(present.then_some(channel))
                    }
                }),
        );
        let found: Vec<Option<Uuid>> = streams.buffer_unordered(4).try_collect().await?;
        Ok(found.into_iter().flatten().collect())
    }

    pub(super) async fn remove_participant(&self, channel: Uuid, identity: &str) -> Result<()> {
        let _: Value = self
            .call(
                "RemoveParticipant",
                &json!({
                    "room": channel,
                    "identity": identity,
                }),
                json!({ "room": channel, "roomAdmin": true }),
            )
            .await?;
        Ok(())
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
