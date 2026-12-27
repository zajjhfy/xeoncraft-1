use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
    response::Response,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{DynamicImage, ImageFormat};
use protocol::{
    ApiError, ErrorCode,
    auth::{RedeemRequest, Role},
    channels::{
        Bootstrap, Channel, ChannelKind, ChannelReadState, CreateChannelRequest,
        MAX_CHANNEL_NAME_LENGTH,
    },
    messages::{
        MAX_CHANNEL_PINS, MAX_MESSAGE_BODY_BYTES, MAX_MESSAGE_IMAGES, Message, MessageKind,
        MessagePage, MessageReply, MessageSearchPage, SendMessageRequest,
    },
};
use serde::de::DeserializeOwned;
use server::{Database, auth, config::Config, http};
use sha2::{Digest, Sha256};
use sqlx::{SqlitePool, migrate::Migrator, sqlite::SqliteConnectOptions};
use std::io::Cursor;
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
                reply_to_id: None,
                images: None,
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

async fn search_response(app: &Router, token: Option<&str>, params: &[(&str, &str)]) -> Response {
    let query: String = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(params)
        .finish();
    app.clone()
        .oneshot(request(
            "GET",
            format!("/api/v1/messages/search?{query}"),
            token,
            None,
        ))
        .await
        .unwrap()
}

async fn search(test: &TestServer, params: &[(&str, &str)]) -> MessageSearchPage {
    let response = search_response(&test.app, Some(&test.token), params).await;
    assert_eq!(response.status(), StatusCode::OK);
    read_json(response).await
}

async fn search_message(test: &TestServer, channel: Uuid, token: &str, body: &str) -> Message {
    let response = send(&test.app, channel, token, Uuid::new_v4(), body).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    read_json(response).await
}

#[tokio::test]
async fn message_search_matches_unicode_substrings_and_literal_terms() {
    let test = TestServer::new().await;
    let message = search_message(&test, test.text, &test.token, "Привет ДА Я Xeoncraft").await;
    let other = search_message(
        &test,
        test.text,
        &test.token,
        "ДА ДА \"тест\" foo-bar test* a:b OR",
    )
    .await;
    for query in ["пРИВ", "CRAFT", "крафт", "я", "да прив"] {
        let result = search(&test, &[("q", query)]).await;
        assert_eq!(result.total_count, 1, "{query}");
        assert_eq!(result.messages, std::slice::from_ref(&message), "{query}");
    }
    for query in [
        "\"тест\"",
        "foo-bar",
        "test*",
        "a:b",
        "OR",
        "\"",
        "*",
        "-",
        ":",
    ] {
        let result = search(&test, &[("q", query)]).await;
        assert_eq!(result.total_count, 1, "{query}");
        assert_eq!(result.messages, std::slice::from_ref(&other), "{query}");
    }
    assert_eq!(search(&test, &[("q", "Прив foo")]).await.total_count, 0);
    assert_eq!(search(&test, &[("q", "NEAR")]).await.total_count, 0);
    let short = search(&test, &[("q", "да"), ("sort", "relevant"), ("limit", "1")]).await;
    assert_eq!(short.total_count, 2);
    assert_eq!(short.messages, [other]);
    assert!(short.has_more);
    assert_eq!(short.next_offset, Some(1));
    let short_next = search(
        &test,
        &[
            ("q", "да"),
            ("sort", "relevant"),
            ("limit", "1"),
            ("offset", "1"),
        ],
    )
    .await;
    assert_eq!(short_next.total_count, 2);
    assert_eq!(short_next.messages, [message]);
    assert!(!short_next.has_more);
    assert_eq!(short_next.next_offset, None);
}

#[tokio::test]
async fn message_search_combines_filters_and_paginates_in_each_order() {
    let test = TestServer::new().await;
    let bob = new_user(&test.pool, "Борис").await;
    let first = search_message(&test, test.text, &test.token, "signal signal signal").await;
    let second = search_message(&test, test.other, &bob, "signal aside").await;
    let last = search_message(&test, test.text, &bob, "separate note").await;
    for (time, message) in [(1_i64, &first), (2, &second), (3, &last)] {
        sqlx::query("UPDATE messages SET created_at = ? WHERE id = ?")
            .bind(time)
            .bind(message.id.to_string())
            .execute(&test.pool)
            .await
            .unwrap();
    }
    let channel = test.text.to_string();
    let author = second.author.id.to_string();
    let channels = format!("{},{},{}", test.text, test.other, test.text);
    let authors = format!("{},{}", first.author.id, second.author.id);
    for (params, count) in [
        (vec![("channel_ids", channel.as_str())], 2),
        (vec![("channel_ids", channels.as_str())], 3),
        (vec![("author_ids", author.as_str())], 2),
        (vec![("author_ids", authors.as_str())], 3),
        (
            vec![
                ("channel_ids", channel.as_str()),
                ("author_ids", author.as_str()),
            ],
            1,
        ),
    ] {
        let page = search(&test, &params).await;
        assert_eq!(page.total_count, count);
        assert_eq!(page.messages.len(), count as usize);
    }
    let combined = search(
        &test,
        &[
            ("channel_ids", &channels),
            ("author_ids", &author),
            ("q", "SIGnal"),
        ],
    )
    .await;
    assert_eq!(combined.total_count, 1);
    assert_eq!(combined.messages[0].id, second.id);

    // Search remains available during a write transaction and sees a consistent read snapshot.
    let writer = test.pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
    for (sort, expected) in [
        ("newest", second.id),
        ("oldest", first.id),
        ("relevant", first.id),
    ] {
        let page = search(&test, &[("sort", sort), ("q", "signal"), ("limit", "1")]).await;
        assert_eq!(page.messages[0].id, expected, "{sort}");
        assert_eq!(page.total_count, 2);
        assert!(page.has_more);
        assert_eq!(page.next_offset, Some(1));
        let next = search(
            &test,
            &[
                ("sort", sort),
                ("q", "signal"),
                ("limit", "1"),
                ("offset", "1"),
            ],
        )
        .await;
        assert_ne!(next.messages[0].id, expected, "{sort}");
        assert_eq!(next.total_count, 2);
        assert!(!next.has_more);
        assert_eq!(next.next_offset, None);
    }
    writer.rollback().await.unwrap();
}

#[tokio::test]
async fn message_search_index_tracks_edits_deletes_and_anonymized_authors() {
    let test = TestServer::new().await;
    let admin = auth::session_user(&test.pool, &test.token)
        .await
        .unwrap()
        .unwrap()
        .id;
    assert!(
        auth::set_role(&test.pool, admin, Role::Admin)
            .await
            .unwrap()
    );
    let bob = new_user(&test.pool, "Борис").await;
    let original = search_message(&test, test.text, &bob, "before edit").await;
    let channel_message = search_message(&test, test.other, &bob, "remove with channel").await;
    let item = path(test.text, &format!("/{}", original.id));
    let edited = test
        .app
        .clone()
        .oneshot(
            Request::patch(&item)
                .header("Authorization", format!("Bearer {bob}"))
                .header("Origin", "https://tauri.localhost")
                .header("Content-Type", "application/json")
                .body(Body::from(r#"{"body":"after edit"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(edited.status(), StatusCode::OK);
    assert_eq!(search(&test, &[("q", "before")]).await.total_count, 0);

    let pin = test
        .app
        .clone()
        .oneshot(request(
            "POST",
            format!("{item}/pin"),
            Some(&test.token),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(pin.status(), StatusCode::OK);
    let history = page(&test.app, test.text, &test.token, "").await;
    assert!(
        history
            .messages
            .iter()
            .any(|message| message.kind == Some(MessageKind::PinNotice))
    );
    let count = search(&test, &[("channel_ids", &test.text.to_string())]).await;
    assert_eq!(count.total_count, 1);

    let deleted_user = test
        .app
        .clone()
        .oneshot(
            Request::post("/api/v1/admin")
                .header("Authorization", format!("Bearer {}", test.token))
                .header("Origin", "https://tauri.localhost")
                .header("Content-Type", "application/json")
                .body(Body::from(
                    serde_json::json!({"action":"delete_user","user_id": original.author.id})
                        .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(deleted_user.status(), StatusCode::OK);
    let history = page(&test.app, test.text, &test.token, "").await;
    let result = search(
        &test,
        &[("q", "after"), ("channel_ids", &test.text.to_string())],
    )
    .await;
    assert_eq!(result.messages, std::slice::from_ref(&history.messages[0]));
    assert_eq!(result.messages[0].author.id, original.author.id);
    assert_ne!(
        result.messages[0].author.display_name,
        original.author.display_name
    );

    let deleted = test
        .app
        .clone()
        .oneshot(request("DELETE", item, Some(&test.token), None))
        .await
        .unwrap();
    assert_eq!(deleted.status(), StatusCode::NO_CONTENT);
    let deleted_channel = channel_mutation_request(
        &test.app,
        "DELETE",
        &test.other.to_string(),
        Some(&test.token),
        None,
    )
    .await;
    assert_eq!(deleted_channel.status(), StatusCode::NO_CONTENT);
    for term in ["after", "remove"] {
        assert_eq!(search(&test, &[("q", term)]).await.total_count, 0);
        let indexed: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH ?")
                .bind(term)
                .fetch_one(&test.pool)
                .await
                .unwrap();
        assert_eq!(indexed, 0);
    }
    assert_eq!(
        search(
            &test,
            &[("channel_ids", &channel_message.channel_id.to_string())]
        )
        .await
        .total_count,
        0
    );
}

#[tokio::test]
async fn message_search_rejects_invalid_requests() {
    let test = TestServer::new().await;
    for token in [None, Some("bad-token")] {
        assert_error(
            search_response(&test.app, token, &[("q", "text")]).await,
            StatusCode::UNAUTHORIZED,
            ErrorCode::SessionInvalid,
        )
        .await;
    }
    let too_many = (0..21)
        .map(|_| Uuid::new_v4().to_string())
        .collect::<Vec<_>>()
        .join(",");
    let long = "я".repeat(129);
    let channel_id = test.text.to_string();
    for params in [
        vec![],
        vec![("q", "  \t")],
        vec![("q", &long)],
        vec![("q", "x"), ("sort", "invalid")],
        vec![("q", "x"), ("limit", "0")],
        vec![("q", "x"), ("limit", "51")],
        vec![("q", "x"), ("offset", "-1")],
        vec![("q", "x"), ("offset", "100001")],
        vec![("channel_ids", "invalid")],
        vec![("author_ids", &too_many)],
        vec![("channel_ids", &channel_id), ("sort", "relevant")],
    ] {
        assert_error(
            search_response(&test.app, Some(&test.token), &params).await,
            StatusCode::BAD_REQUEST,
            ErrorCode::InvalidRequest,
        )
        .await;
    }
    assert_error(
        search_response(
            &test.app,
            Some(&test.token),
            &[("channel_ids", &test.voice.to_string())],
        )
        .await,
        StatusCode::FORBIDDEN,
        ErrorCode::ChannelNotText,
    )
    .await;
}

#[tokio::test]
async fn pin_notices_are_recorded_once_and_unpin_is_reserved_for_the_pinner_or_admin() {
    let test = TestServer::new().await;
    let pinner = new_user(&test.pool, "Миша").await;
    let original: Message = read_json(
        send(
            &test.app,
            test.text,
            &test.token,
            Uuid::new_v4(),
            "Сообщение",
        )
        .await,
    )
    .await;
    let item = path(test.text, &format!("/{}", original.id));
    let pin = |method: &str, token: &str| {
        test.app
            .clone()
            .oneshot(request(method, format!("{item}/pin"), Some(token), None))
    };

    let (first, retry) = tokio::join!(pin("POST", &pinner), pin("POST", &pinner));
    let first = first.unwrap();
    let retry = retry.unwrap();
    assert_eq!(first.status(), StatusCode::OK);
    assert_eq!(retry.status(), StatusCode::OK);
    let pinned: Message = read_json(first).await;
    assert_eq!(read_json::<Message>(retry).await, pinned);
    assert_error(
        pin("DELETE", &test.token).await.unwrap(),
        StatusCode::FORBIDDEN,
        ErrorCode::MessageForbidden,
    )
    .await;
    let history = page(&test.app, test.text, &test.token, "?after=0").await;
    assert_eq!(sequence(&history), [1, 2]);
    let notice = &history.messages[1];
    assert_eq!(notice.kind, Some(MessageKind::PinNotice));
    assert_eq!(Some(&notice.author), pinned.pinned_by.as_ref());
    assert_eq!(notice.body, "Миша закрепляет сообщение");
    assert!(matches!(
        &notice.reply_to,
        Some(MessageReply::Available { id, .. }) if *id == original.id
    ));
    let delete_notice = |id, token: &str| {
        test.app.clone().oneshot(request(
            "DELETE",
            path(test.text, &format!("/{id}")),
            Some(token),
            None,
        ))
    };
    assert_error(
        delete_notice(notice.id, &test.token).await.unwrap(),
        StatusCode::FORBIDDEN,
        ErrorCode::MessageForbidden,
    )
    .await;
    assert_eq!(
        delete_notice(notice.id, &pinner).await.unwrap().status(),
        StatusCode::NO_CONTENT,
    );
    let after_delete = page(&test.app, test.text, &test.token, "?after=0").await;
    assert_eq!(after_delete.messages, [pinned]);

    let unpinned = pin("DELETE", &pinner).await.unwrap();
    assert_eq!(unpinned.status(), StatusCode::OK);
    assert!(read_json::<Message>(unpinned).await.pinned_by.is_none());
    assert_eq!(pin("POST", &pinner).await.unwrap().status(), StatusCode::OK);
    assert!(
        auth::set_role(&test.pool, original.author.id, Role::Admin)
            .await
            .unwrap()
    );
    let unpinned = pin("DELETE", &test.token).await.unwrap();
    assert_eq!(unpinned.status(), StatusCode::OK);
    assert!(read_json::<Message>(unpinned).await.pinned_by.is_none());
    let history = page(&test.app, test.text, &test.token, "?after=0").await;
    assert_eq!(sequence(&history), [1, 3]);
    assert_eq!(
        delete_notice(history.messages[1].id, &test.token)
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT,
    );
    assert_eq!(pin("POST", &pinner).await.unwrap().status(), StatusCode::OK);
    let deleted = test
        .app
        .clone()
        .oneshot(request("DELETE", item.clone(), Some(&test.token), None))
        .await
        .unwrap();
    assert_eq!(deleted.status(), StatusCode::NO_CONTENT);
    let history = page(&test.app, test.text, &test.token, "?after=0").await;
    assert_eq!(sequence(&history), [4]);
    assert!(history.messages.iter().all(|message| {
        message.kind == Some(MessageKind::PinNotice)
            && message.reply_to == Some(MessageReply::Deleted { id: original.id })
    }));
}

#[tokio::test]
async fn images_are_validated_stored_with_the_message_and_authenticated() {
    let test = TestServer::new().await;
    let mut fixtures = Vec::new();
    for (format, mime) in [
        (ImageFormat::Png, "image/png"),
        (ImageFormat::Jpeg, "image/jpeg"),
        (ImageFormat::Gif, "image/gif"),
        (ImageFormat::WebP, "image/webp"),
    ] {
        let mut bytes = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(2, 1)
            .write_to(&mut bytes, format)
            .unwrap();
        fixtures.push((mime, bytes.into_inner()));
    }
    let images: Vec<_> = (0..MAX_MESSAGE_IMAGES)
        .map(|index| STANDARD.encode(&fixtures[index % fixtures.len()].1))
        .collect();
    let client_message_id = Uuid::new_v4();
    let upload = |images| {
        test.app.clone().oneshot(request(
            "POST",
            path(test.text, ""),
            Some(&test.token),
            Some(SendMessageRequest {
                client_message_id,
                body: String::new(),
                reply_to_id: None,
                images: Some(images),
            }),
        ))
    };
    let mut invalid = images.clone();
    invalid[1] = STANDARD.encode(b"<svg></svg>");
    for invalid in [invalid, vec![images[0].clone(); MAX_MESSAGE_IMAGES + 1]] {
        assert_error(
            upload(invalid).await.unwrap(),
            StatusCode::BAD_REQUEST,
            ErrorCode::InvalidRequest,
        )
        .await;
    }
    let response = upload(images.clone()).await.unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    let message: Message = read_json(response).await;
    assert_eq!(message.seq, "1");
    let assets = message.images.as_ref().unwrap();
    assert_eq!(assets.len(), MAX_MESSAGE_IMAGES);
    assert_eq!(
        read_json::<Message>(upload(images.clone()).await.unwrap()).await,
        message
    );
    let mut changed = images;
    changed.swap(0, 1);
    assert_error(
        upload(changed).await.unwrap(),
        StatusCode::CONFLICT,
        ErrorCode::MessageConflict,
    )
    .await;

    let read = |id, token: Option<&str>| {
        test.app.clone().oneshot(request(
            "GET",
            format!("/api/v1/message-images/{id}"),
            token,
            None,
        ))
    };
    assert_eq!(
        read(assets[0].id, None).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    let reader = new_user(&test.pool, "Читатель").await;
    let reopened = Database::open(&test.config).await.unwrap();
    let app = http::router(reopened, &test.config).await.unwrap();
    assert_eq!(
        page(&app, test.text, &reader, "?after=0")
            .await
            .messages
            .as_slice(),
        std::slice::from_ref(&message),
    );
    for (index, asset) in assets.iter().enumerate() {
        let (mime, bytes) = &fixtures[index % fixtures.len()];
        assert_eq!((asset.width, asset.height), (2, 1));
        let response = read(asset.id, Some(&reader)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["content-type"], *mime);
        assert_eq!(response.headers()["x-content-type-options"], "nosniff");
        assert_eq!(response.headers()["cache-control"], "no-store");
        assert_eq!(
            &to_bytes(response.into_body(), 8192).await.unwrap()[..],
            bytes
        );
    }
    assert_eq!(
        test.app
            .clone()
            .oneshot(request(
                "DELETE",
                path(test.text, &format!("/{}", message.id)),
                Some(&test.token),
                None,
            ))
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        read(assets[0].id, Some(&reader)).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn reaction_retries_and_concurrent_members_update_only_their_own_reaction() {
    let test = TestServer::new().await;
    let second = new_user(&test.pool, "Миша").await;
    let message: Message =
        read_json(send(&test.app, test.text, &test.token, Uuid::new_v4(), "🙂").await).await;
    let reaction = |token: &str, emoji: &str, active| {
        test.app.clone().oneshot(
            Request::post(path(test.text, &format!("/{}/reactions", message.id)))
                .header("Origin", "https://tauri.localhost")
                .header("Authorization", format!("Bearer {token}"))
                .header("Content-Type", "application/json")
                .body(Body::from(
                    serde_json::json!({ "emoji": emoji, "active": active }).to_string(),
                ))
                .unwrap(),
        )
    };
    assert_error(
        reaction(&test.token, "not an emoji", true).await.unwrap(),
        StatusCode::BAD_REQUEST,
        ErrorCode::InvalidRequest,
    )
    .await;
    let emoji = "👩🏽‍💻";
    let (first, duplicate, other) = tokio::join!(
        reaction(&test.token, emoji, true),
        reaction(&test.token, emoji, true),
        reaction(&second, emoji, true),
    );
    for response in [first, duplicate, other] {
        assert_eq!(response.unwrap().status(), StatusCode::OK);
    }
    let stored = page(&test.app, test.text, &test.token, "")
        .await
        .messages
        .remove(0);
    assert_eq!(stored.revision.as_deref(), Some("2"));
    let reactions = stored.reactions.unwrap();
    assert_eq!(reactions.len(), 1);
    assert_eq!(reactions[0].emoji, emoji);
    assert_eq!(reactions[0].user_ids.len(), 2);
    let one: Message = read_json(reaction(&second, emoji, false).await.unwrap()).await;
    assert_eq!(
        one.reactions.as_ref().unwrap()[0].user_ids,
        [message.author.id]
    );
    let replay: Message = read_json(reaction(&second, emoji, false).await.unwrap()).await;
    assert_eq!(replay, one);
    let empty: Message = read_json(reaction(&test.token, emoji, false).await.unwrap()).await;
    assert!(empty.reactions.is_none());
    assert_eq!(empty.revision.as_deref(), Some("4"));
}

#[tokio::test]
async fn editing_and_deleting_preserve_send_retries_and_independent_replies() {
    let test = TestServer::new().await;
    let nonce = Uuid::new_v4();
    let original: Message =
        read_json(send(&test.app, test.text, &test.token, nonce, "original").await).await;
    let original_version = page(&test.app, test.text, &test.token, "")
        .await
        .history_version
        .expect("message history version");
    let reply: Message = read_json(
        test.app
            .clone()
            .oneshot(request(
                "POST",
                path(test.text, ""),
                Some(&test.token),
                Some(SendMessageRequest {
                    client_message_id: Uuid::new_v4(),
                    body: "reply".into(),
                    reply_to_id: Some(original.id),
                    images: None,
                }),
            ))
            .await
            .unwrap(),
    )
    .await;
    let after_append = page(&test.app, test.text, &test.token, "?after=1").await;
    assert_eq!(
        after_append.history_version.as_deref(),
        Some(original_version.as_str())
    );
    assert_eq!(after_append.messages[0].id, reply.id);
    let item = path(test.text, &format!("/{}", original.id));
    let edited = test
        .app
        .clone()
        .oneshot(
            Request::patch(&item)
                .header("Authorization", format!("Bearer {}", test.token))
                .header("Origin", "https://tauri.localhost")
                .header("Content-Type", "application/json")
                .body(Body::from(r#"{"body":"edited"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(edited.status(), StatusCode::OK);
    let retry = send(&test.app, test.text, &test.token, nonce, "original").await;
    assert_eq!(retry.status(), StatusCode::OK);
    assert_eq!(read_json::<Message>(retry).await.body, "edited");
    assert_error(
        send(&test.app, test.text, &test.token, nonce, "edited").await,
        StatusCode::CONFLICT,
        ErrorCode::MessageConflict,
    )
    .await;
    let page_before_delete = page(&test.app, test.text, &test.token, "").await;
    assert_ne!(
        page_before_delete.history_version.as_deref(),
        Some(original_version.as_str())
    );
    assert!(matches!(
        &page_before_delete.messages[1].reply_to,
        Some(MessageReply::Available { body, .. }) if body == "edited"
    ));

    let deleted = test
        .app
        .clone()
        .oneshot(request("DELETE", item, Some(&test.token), None))
        .await
        .unwrap();
    assert_eq!(deleted.status(), StatusCode::NO_CONTENT);
    assert_error(
        send(&test.app, test.text, &test.token, nonce, "original").await,
        StatusCode::CONFLICT,
        ErrorCode::MessageConflict,
    )
    .await;
    let history = page(&test.app, test.text, &test.token, "?after=0").await;
    assert_ne!(history.history_version, page_before_delete.history_version);
    assert_eq!(history.snapshot_seq, "2");
    assert_eq!(history.messages.len(), 1);
    assert_eq!(history.messages[0].id, reply.id);
    assert_eq!(
        history.messages[0].reply_to,
        Some(MessageReply::Deleted { id: original.id })
    );
    sqlx::query("UPDATE users SET display_name = 'New name' WHERE id = ?")
        .bind(original.author.id.to_string())
        .execute(&test.pool)
        .await
        .unwrap();
    let after_profile = page(&test.app, test.text, &test.token, "?after=2").await;
    assert_ne!(after_profile.history_version, history.history_version);
    assert!(after_profile.messages.is_empty());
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

    let author = auth::session_user(&test.pool, &test.token)
        .await
        .unwrap()
        .unwrap();
    let code = auth::issue_code(
        &test.pool,
        auth::InviteFor::DeviceLogin { user_id: author.id },
        5,
    )
    .await
    .unwrap();
    let other_session = auth::redeem(&test.pool, RedeemRequest::DeviceLogin { code })
        .await
        .unwrap()
        .token;
    let mut concurrent = tokio::task::JoinSet::new();
    for session in [&test.token, &other_session].into_iter().cycle().take(10) {
        let app = test.app.clone();
        let token = session.clone();
        let channel = test.text;
        concurrent
            .spawn(async move { send(&app, channel, &token, Uuid::new_v4(), "distinct").await });
    }
    let mut created = 0;
    for response in concurrent.join_all().await {
        if response.status() == StatusCode::CREATED {
            created += 1;
            continue;
        }
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        let retry_header: u32 = response.headers()["retry-after"]
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        let error: ApiError = read_json(response).await;
        assert_eq!(error.code, ErrorCode::RateLimited);
        assert_eq!(error.retry_after, Some(retry_header));
        assert!((1..=5).contains(&retry_header));
    }
    assert_eq!(created, 3);
    let result = page(&test.app, test.text, &test.token, "").await;
    assert_eq!(sequence(&result), (1..=6).collect::<Vec<_>>());
    assert_eq!(result.messages[0].body, " exact ");
    assert_eq!(send_to_text(id, " exact ").await.status(), StatusCode::OK);
    assert_eq!(
        send(
            &test.app,
            test.other,
            &test.token,
            Uuid::new_v4(),
            "another channel"
        )
        .await
        .status(),
        StatusCode::CREATED
    );
    assert_eq!(
        send(
            &test.app,
            test.text,
            &other_author,
            Uuid::new_v4(),
            "another author"
        )
        .await
        .status(),
        StatusCode::CREATED
    );

    let first = &result.messages[0];
    let delete = test
        .app
        .clone()
        .oneshot(request(
            "DELETE",
            path(test.text, &format!("/{}", first.id)),
            Some(&test.token),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(delete.status(), StatusCode::NO_CONTENT);
    let rejected_id = Uuid::new_v4();
    assert_eq!(
        send_to_text(rejected_id, "after expiry").await.status(),
        StatusCode::TOO_MANY_REQUESTS
    );

    // Age just one slot to exercise the sliding window without sleeping.
    sqlx::query("UPDATE message_send_rate SET sent_at = 0 WHERE rowid = (
        SELECT rowid FROM message_send_rate WHERE channel_id = ? AND author_id = ? ORDER BY sent_at, rowid LIMIT 1
    )")
    .bind(test.text.to_string())
    .bind(first.author.id.to_string())
    .execute(&test.pool)
    .await
    .unwrap();
    let after_expiry = send_to_text(rejected_id, "after expiry").await;
    assert_eq!(after_expiry.status(), StatusCode::CREATED);
    assert_eq!(read_json::<Message>(after_expiry).await.seq, "8");
    assert_eq!(
        send_to_text(Uuid::new_v4(), "still full").await.status(),
        StatusCode::TOO_MANY_REQUESTS
    );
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
    for index in 0..105 {
        if index % 5 == 0 {
            sqlx::query("UPDATE message_send_rate SET sent_at = 0")
                .execute(&test.pool)
                .await
                .unwrap();
        }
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
    sqlx::query("UPDATE message_send_rate SET sent_at = 0")
        .execute(&test.pool)
        .await
        .unwrap();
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
async fn media_migration_preserves_edited_text_pins_notices_and_send_retries() {
    let directory = TempDir::new().unwrap();
    let config = config(&directory);
    tokio::fs::write(&config.seed_path, SEED).await.unwrap();
    let pool = SqlitePool::connect_with(
        SqliteConnectOptions::new()
            .filename(&config.db_path)
            .create_if_missing(true),
    )
    .await
    .unwrap();
    let mut previous = sqlx::migrate!();
    previous
        .migrations
        .to_mut()
        .retain(|migration| migration.version < 8);
    previous.run(&pool).await.unwrap();
    let token = new_user(&pool, "Лена").await;
    let author = auth::session_user(&pool, &token).await.unwrap().unwrap().id;
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channels (id, slug, name, kind, position, last_message_seq)
                 VALUES (?, 'existing', 'Existing', 'text', 1, 2)",
    )
    .bind(channel.to_string())
    .execute(&pool)
    .await
    .unwrap();
    let original = Uuid::new_v4();
    let attempt = Uuid::new_v4();
    let notice = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO messages
        (id, channel_id, author_id, client_message_id, seq, body, created_at, edited_at,
         original_body_hash, pinned_at, pinned_by)
        VALUES (?, ?, ?, ?, 1, 'edited', 1, 2, ?, 3, ?)",
    )
    .bind(original.to_string())
    .bind(channel.to_string())
    .bind(author.to_string())
    .bind(attempt.to_string())
    .bind(&Sha256::digest(b"original")[..])
    .bind(author.to_string())
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO messages
        (id, channel_id, author_id, client_message_id, seq, body, created_at, reply_to_id, is_pin_notice)
        VALUES (?, ?, ?, ?, 2, 'notice', 3, ?, 1)")
        .bind(notice.to_string()).bind(channel.to_string()).bind(author.to_string())
        .bind(Uuid::new_v4().to_string()).bind(original.to_string()).execute(&pool).await.unwrap();
    pool.close().await;

    let database = Database::open(&config).await.unwrap();
    let app = http::router(database, &config).await.unwrap();
    let history = page(&app, channel, &token, "?after=0").await;
    assert_eq!(sequence(&history), [1, 2]);
    let saved = &history.messages[0];
    assert_eq!((saved.id, saved.body.as_str()), (original, "edited"));
    assert_eq!(saved.pinned_by.as_ref().map(|user| user.id), Some(author));
    assert!(saved.edited_at.is_some() && saved.pinned_at.is_some());
    assert_eq!(history.messages[1].id, notice);
    assert_eq!(history.messages[1].kind, Some(MessageKind::PinNotice));
    assert!(matches!(&history.messages[1].reply_to,
        Some(MessageReply::Available { id, body, .. }) if *id == original && body == "edited"));
    let indexed: MessageSearchPage =
        read_json(search_response(&app, Some(&token), &[("q", "edited")]).await).await;
    let notice_search: MessageSearchPage =
        read_json(search_response(&app, Some(&token), &[("q", "notice")]).await).await;
    assert_eq!(indexed.messages, std::slice::from_ref(saved));
    assert_eq!(notice_search.total_count, 0);
    let retry = send(&app, channel, &token, attempt, "original").await;
    assert_eq!(retry.status(), StatusCode::OK);
    assert_eq!(&read_json::<Message>(retry).await, saved);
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

async fn create_channel_request(
    app: &Router,
    token: Option<&str>,
    body: serde_json::Value,
) -> Response {
    let mut builder = Request::builder()
        .method("POST")
        .uri("/api/v1/channels")
        .header("Origin", "https://tauri.localhost")
        .header("Content-Type", "application/json");
    if let Some(token) = token {
        builder = builder.header("Authorization", format!("Bearer {token}"));
    }
    app.clone()
        .oneshot(builder.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap()
}

#[tokio::test]
async fn only_admins_can_create_text_and_voice_channels_and_everyone_can_use_them() {
    let test = TestServer::new().await;
    let member_token = new_user(&test.pool, "Дима").await;
    let admin_id = auth::session_user(&test.pool, &test.token)
        .await
        .unwrap()
        .unwrap()
        .id;

    // Unauthenticated requests are rejected.
    assert_error(
        test.app
            .clone()
            .oneshot(request("GET", "/api/v1/channels".into(), None, None))
            .await
            .unwrap(),
        StatusCode::UNAUTHORIZED,
        ErrorCode::SessionInvalid,
    )
    .await;
    assert_error(
        create_channel_request(
            &test.app,
            None,
            serde_json::json!({"name": "Новости", "kind": "text"}),
        )
        .await,
        StatusCode::UNAUTHORIZED,
        ErrorCode::SessionInvalid,
    )
    .await;

    // Members cannot create text or voice channels.
    for payload in [
        serde_json::json!({"name": "Новости", "kind": "text"}),
        serde_json::json!({"name": "Игровая", "kind": "voice"}),
        serde_json::json!({"name": "", "kind": "text"}),
    ] {
        assert_error(
            create_channel_request(&test.app, Some(&member_token), payload).await,
            StatusCode::FORBIDDEN,
            ErrorCode::AdminRequired,
        )
        .await;
    }

    assert!(
        auth::set_role(&test.pool, admin_id, Role::Admin)
            .await
            .unwrap()
    );

    // Admin validation rejects empty, control characters, overly long names, and unknown fields.
    let too_long = "а".repeat(MAX_CHANNEL_NAME_LENGTH + 1);
    for invalid in [
        serde_json::json!({"name": "", "kind": "text"}),
        serde_json::json!({"name": "   \t ", "kind": "voice"}),
        serde_json::json!({"name": "строка1\nстрока2", "kind": "text"}),
        serde_json::json!({"name": "\u{0007}bell", "kind": "text"}),
        serde_json::json!({"name": too_long, "kind": "text"}),
        serde_json::json!({"name": "Ок", "kind": "text", "slug": "rules"}),
    ] {
        assert_error(
            create_channel_request(&test.app, Some(&test.token), invalid).await,
            StatusCode::BAD_REQUEST,
            ErrorCode::InvalidRequest,
        )
        .await;
    }

    // Admin creates a text channel and a voice channel (concurrently as well).
    let max_name = "ж".repeat(MAX_CHANNEL_NAME_LENGTH);
    let (text_res, voice_res) = tokio::join!(
        create_channel_request(
            &test.app,
            Some(&test.token),
            serde_json::json!({"name": format!("  {max_name}  "), "kind": "text"}),
        ),
        create_channel_request(
            &test.app,
            Some(&test.token),
            serde_json::to_value(CreateChannelRequest {
                name: "  Игровая 2 ".into(),
                kind: ChannelKind::Voice,
            })
            .unwrap(),
        ),
    );
    assert_eq!(text_res.status(), StatusCode::CREATED);
    assert_eq!(voice_res.status(), StatusCode::CREATED);
    let created_text: Channel = read_json(text_res).await;
    let created_voice: Channel = read_json(voice_res).await;
    assert_eq!(created_text.name, max_name);
    assert_eq!(created_text.kind, ChannelKind::Text);
    assert_eq!(created_voice.name, "Игровая 2");
    assert_eq!(created_voice.kind, ChannelKind::Voice);
    assert_ne!(created_text.id, created_voice.id);
    assert_ne!(created_text.slug, created_voice.slug);
    assert_ne!(created_text.position, created_voice.position);
    assert!(created_text.position > 40 && created_voice.position > 40);

    // Both channels appear in GET /api/v1/channels and survive database reopen.
    let listed: Vec<Channel> = read_json(
        test.app
            .clone()
            .oneshot(request(
                "GET",
                "/api/v1/channels".into(),
                Some(&member_token),
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert!(listed.contains(&created_text));
    assert!(listed.contains(&created_voice));

    // A regular member can send and read messages in the new text channel, not the voice channel.
    let sent = send(
        &test.app,
        created_text.id,
        &member_token,
        Uuid::new_v4(),
        "привет в новом канале",
    )
    .await;
    assert_eq!(sent.status(), StatusCode::CREATED);
    let msg: Message = read_json(sent).await;
    assert_eq!(msg.seq, "1");
    assert_eq!(msg.body, "привет в новом канале");
    assert_error(
        send(
            &test.app,
            created_voice.id,
            &member_token,
            Uuid::new_v4(),
            "нельзя",
        )
        .await,
        StatusCode::FORBIDDEN,
        ErrorCode::ChannelNotText,
    )
    .await;

    // Demoting the admin immediately revokes channel creation rights.
    assert!(
        auth::set_role(&test.pool, admin_id, Role::Member)
            .await
            .unwrap()
    );
    assert_error(
        create_channel_request(
            &test.app,
            Some(&test.token),
            serde_json::json!({"name": "После снятия", "kind": "text"}),
        )
        .await,
        StatusCode::FORBIDDEN,
        ErrorCode::AdminRequired,
    )
    .await;

    // Newly created channels and their messages survive restart.
    test.pool.close().await;
    let reopened = http::router(Database::open(&test.config).await.unwrap(), &test.config)
        .await
        .unwrap();
    let bootstrap: Bootstrap = read_json(
        reopened
            .clone()
            .oneshot(request(
                "GET",
                "/api/v1/bootstrap".into(),
                Some(&member_token),
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert!(bootstrap.channels.contains(&created_text));
    assert!(bootstrap.channels.contains(&created_voice));
    let history = page(&reopened, created_text.id, &member_token, "").await;
    assert_eq!(history.messages.len(), 1);
    assert_eq!(history.messages[0].id, msg.id);
}

async fn channel_mutation_request(
    app: &Router,
    method: &str,
    channel_id: &str,
    token: Option<&str>,
    body: Option<serde_json::Value>,
) -> Response {
    let mut builder = Request::builder()
        .method(method)
        .uri(format!("/api/v1/channels/{channel_id}"))
        .header("Origin", "https://tauri.localhost");
    if let Some(token) = token {
        builder = builder.header("Authorization", format!("Bearer {token}"));
    }
    let body = match body {
        Some(value) => {
            builder = builder.header("Content-Type", "application/json");
            Body::from(value.to_string())
        }
        None => Body::empty(),
    };
    app.clone()
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap()
}

#[tokio::test]
async fn admin_can_update_and_delete_channels_cleaning_messages_and_preserving_changes() {
    let test = TestServer::new().await;
    let member_token = new_user(&test.pool, "Дима").await;
    let admin_id = auth::session_user(&test.pool, &test.token)
        .await
        .unwrap()
        .unwrap()
        .id;
    assert!(
        auth::set_role(&test.pool, admin_id, Role::Admin)
            .await
            .unwrap()
    );

    // CORS preflight allows PATCH and DELETE for the allowed WebView origin.
    for method in ["PATCH", "DELETE"] {
        let preflight = test
            .app
            .clone()
            .oneshot(
                Request::builder()
                    .method("OPTIONS")
                    .uri(format!("/api/v1/channels/{}", test.text))
                    .header("Origin", "https://tauri.localhost")
                    .header("Access-Control-Request-Method", method)
                    .header(
                        "Access-Control-Request-Headers",
                        "authorization,content-type",
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(preflight.status(), StatusCode::OK);
        assert_eq!(
            preflight.headers()["access-control-allow-origin"],
            "https://tauri.localhost"
        );
    }

    let created_text: Channel = read_json(
        create_channel_request(
            &test.app,
            Some(&test.token),
            serde_json::json!({"name": "Временный чат", "kind": "text"}),
        )
        .await,
    )
    .await;
    let created_voice: Channel = read_json(
        create_channel_request(
            &test.app,
            Some(&test.token),
            serde_json::json!({"name": "Временный голос", "kind": "voice"}),
        )
        .await,
    )
    .await;
    let text_id = created_text.id.to_string();
    let voice_id = created_voice.id.to_string();

    // Write a message to verify delete cleans up FK-linked messages atomically.
    assert_eq!(
        send(
            &test.app,
            created_text.id,
            &member_token,
            Uuid::new_v4(),
            "сообщение перед переименованием и удалением",
        )
        .await
        .status(),
        StatusCode::CREATED
    );

    // Auth & role checks on PATCH and DELETE.
    assert_error(
        channel_mutation_request(
            &test.app,
            "PATCH",
            &text_id,
            None,
            Some(serde_json::json!({"name": "Без токена"})),
        )
        .await,
        StatusCode::UNAUTHORIZED,
        ErrorCode::SessionInvalid,
    )
    .await;
    assert_error(
        channel_mutation_request(&test.app, "DELETE", &text_id, None, None).await,
        StatusCode::UNAUTHORIZED,
        ErrorCode::SessionInvalid,
    )
    .await;
    assert_error(
        channel_mutation_request(
            &test.app,
            "PATCH",
            &text_id,
            Some(&member_token),
            Some(serde_json::json!({"name": "От участника"})),
        )
        .await,
        StatusCode::FORBIDDEN,
        ErrorCode::AdminRequired,
    )
    .await;
    assert_error(
        channel_mutation_request(&test.app, "DELETE", &text_id, Some(&member_token), None).await,
        StatusCode::FORBIDDEN,
        ErrorCode::AdminRequired,
    )
    .await;

    // Validation and 404 checks.
    assert_error(
        channel_mutation_request(
            &test.app,
            "PATCH",
            "not-a-uuid",
            Some(&test.token),
            Some(serde_json::json!({"name": "Ок"})),
        )
        .await,
        StatusCode::BAD_REQUEST,
        ErrorCode::InvalidRequest,
    )
    .await;
    let missing = Uuid::new_v4().to_string();
    assert_error(
        channel_mutation_request(
            &test.app,
            "PATCH",
            &missing,
            Some(&test.token),
            Some(serde_json::json!({"name": "Нет"})),
        )
        .await,
        StatusCode::NOT_FOUND,
        ErrorCode::ChannelNotFound,
    )
    .await;
    assert_error(
        channel_mutation_request(&test.app, "DELETE", &missing, Some(&test.token), None).await,
        StatusCode::NOT_FOUND,
        ErrorCode::ChannelNotFound,
    )
    .await;
    for invalid in [
        serde_json::json!({}),
        serde_json::json!({"name": "   "}),
        serde_json::json!({"name": "a\nb"}),
        serde_json::json!({"name": "x".repeat(MAX_CHANNEL_NAME_LENGTH + 1)}),
        serde_json::json!({"name": "Ок", "kind": "voice"}),
    ] {
        assert_error(
            channel_mutation_request(
                &test.app,
                "PATCH",
                &text_id,
                Some(&test.token),
                Some(invalid),
            )
            .await,
            StatusCode::BAD_REQUEST,
            ErrorCode::InvalidRequest,
        )
        .await;
    }

    // Rename & reposition text channel; rename voice channel.
    let updated_text_res = channel_mutation_request(
        &test.app,
        "PATCH",
        &text_id,
        Some(&test.token),
        Some(serde_json::json!({"name": "  Переименованный чат ", "position": 1})),
    )
    .await;
    assert_eq!(updated_text_res.status(), StatusCode::OK);
    let updated_text: Channel = read_json(updated_text_res).await;
    assert_eq!(updated_text.id, created_text.id);
    assert_eq!(updated_text.name, "Переименованный чат");
    assert_eq!(updated_text.position, 1);
    assert_eq!(updated_text.kind, ChannelKind::Text);

    let updated_voice_res = channel_mutation_request(
        &test.app,
        "PATCH",
        &voice_id,
        Some(&test.token),
        Some(serde_json::json!({"name": "Переименованный голос"})),
    )
    .await;
    assert_eq!(updated_voice_res.status(), StatusCode::OK);
    let updated_voice: Channel = read_json(updated_voice_res).await;
    assert_eq!(updated_voice.name, "Переименованный голос");
    assert_eq!(updated_voice.position, created_voice.position);

    // Repositioned text channel now comes first in GET /api/v1/channels and keeps its history.
    let listed: Vec<Channel> = read_json(
        test.app
            .clone()
            .oneshot(request(
                "GET",
                "/api/v1/channels".into(),
                Some(&member_token),
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(listed[0], updated_text);
    assert!(listed.contains(&updated_voice));
    assert_eq!(
        page(&test.app, created_text.id, &member_token, "")
            .await
            .messages
            .len(),
        1
    );

    // Delete text channel (with messages) and voice channel.
    assert_eq!(
        channel_mutation_request(&test.app, "DELETE", &text_id, Some(&test.token), None)
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        channel_mutation_request(&test.app, "DELETE", &voice_id, Some(&test.token), None)
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_error(
        channel_mutation_request(&test.app, "DELETE", &text_id, Some(&test.token), None).await,
        StatusCode::NOT_FOUND,
        ErrorCode::ChannelNotFound,
    )
    .await;
    assert_error(
        read(&test.app, created_text.id, Some(&member_token), "").await,
        StatusCode::NOT_FOUND,
        ErrorCode::ChannelNotFound,
    )
    .await;

    // Rename a surviving channel and verify deletion + rename persist across reopen.
    let renamed_general: Channel = read_json(
        channel_mutation_request(
            &test.app,
            "PATCH",
            &test.text.to_string(),
            Some(&test.token),
            Some(serde_json::json!({"name": "Главный"})),
        )
        .await,
    )
    .await;
    assert_eq!(renamed_general.name, "Главный");

    test.pool.close().await;
    let reopened = http::router(Database::open(&test.config).await.unwrap(), &test.config)
        .await
        .unwrap();
    let bootstrap: Bootstrap = read_json(
        reopened
            .clone()
            .oneshot(request(
                "GET",
                "/api/v1/bootstrap".into(),
                Some(&member_token),
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert!(!bootstrap.channels.iter().any(|ch| ch.id == created_text.id));
    assert!(
        !bootstrap
            .channels
            .iter()
            .any(|ch| ch.id == created_voice.id)
    );
    assert!(bootstrap.channels.contains(&renamed_general));
}

async fn mark_read_request(
    app: &Router,
    channel_id: Uuid,
    token: Option<&str>,
    body: serde_json::Value,
) -> Response {
    let mut builder = Request::builder()
        .method("POST")
        .uri(format!("/api/v1/channels/{channel_id}/read"))
        .header("Origin", "https://tauri.localhost")
        .header("Content-Type", "application/json");
    if let Some(token) = token {
        builder = builder.header("Authorization", format!("Bearer {token}"));
    }
    app.clone()
        .oneshot(builder.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap()
}

#[tokio::test]
async fn read_states_track_unread_counts_ignore_own_and_pin_notices_and_survive_restarts() {
    let test = TestServer::new().await;
    let alice = test.token.clone();
    let bob = new_user(&test.pool, "Боб").await;

    // Initial bootstrap includes read states only for text channels.
    let initial: Bootstrap = read_json(
        test.app
            .clone()
            .oneshot(request("GET", "/api/v1/bootstrap".into(), Some(&bob), None))
            .await
            .unwrap(),
    )
    .await;
    let states = initial.read_states.expect("bootstrap includes read_states");
    assert!(!states.iter().any(|state| state.channel_id == test.voice));
    assert_eq!(
        states
            .iter()
            .find(|state| state.channel_id == test.text)
            .unwrap(),
        &ChannelReadState {
            channel_id: test.text,
            last_read_seq: "0".into(),
            latest_seq: "0".into(),
            unread_count: 0,
            first_unread_seq: None,
        }
    );

    // Alice sends 2 messages in `general`; Alice has 0 unread (auto-advanced), Bob has 2.
    let first: Message =
        read_json(send(&test.app, test.text, &alice, Uuid::new_v4(), "раз").await).await;
    let second: Message =
        read_json(send(&test.app, test.text, &alice, Uuid::new_v4(), "два").await).await;
    assert_eq!((first.seq.as_str(), second.seq.as_str()), ("1", "2"));

    // Pinning creates a pin_notice (seq 3) which must NOT count as unread for Bob.
    let pin_res = test
        .app
        .clone()
        .oneshot(request(
            "POST",
            format!("/api/v1/channels/{}/messages/{}/pin", test.text, first.id),
            Some(&alice),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(pin_res.status(), StatusCode::OK);

    let alice_states: Vec<ChannelReadState> = read_json(
        test.app
            .clone()
            .oneshot(request(
                "GET",
                "/api/v1/read-states".into(),
                Some(&alice),
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        alice_states
            .iter()
            .find(|state| state.channel_id == test.text)
            .unwrap(),
        &ChannelReadState {
            channel_id: test.text,
            last_read_seq: "3".into(),
            latest_seq: "3".into(),
            unread_count: 0,
            first_unread_seq: None,
        }
    );

    let bob_states: Vec<ChannelReadState> = read_json(
        test.app
            .clone()
            .oneshot(request(
                "GET",
                "/api/v1/read-states".into(),
                Some(&bob),
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        bob_states
            .iter()
            .find(|state| state.channel_id == test.text)
            .unwrap(),
        &ChannelReadState {
            channel_id: test.text,
            last_read_seq: "0".into(),
            latest_seq: "3".into(),
            unread_count: 2,
            first_unread_seq: Some("1".into()),
        }
    );

    // A newly registered user starts caught up with existing history.
    let carol = new_user(&test.pool, "Карол").await;
    let carol_states: Vec<ChannelReadState> = read_json(
        test.app
            .clone()
            .oneshot(request(
                "GET",
                "/api/v1/read-states".into(),
                Some(&carol),
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        carol_states
            .iter()
            .find(|state| state.channel_id == test.text)
            .unwrap(),
        &ChannelReadState {
            channel_id: test.text,
            last_read_seq: "3".into(),
            latest_seq: "3".into(),
            unread_count: 0,
            first_unread_seq: None,
        }
    );

    // Deleting the first unread message decrements Bob's unread count and shifts first_unread_seq.
    let delete_res = test
        .app
        .clone()
        .oneshot(request(
            "DELETE",
            format!("/api/v1/channels/{}/messages/{}", test.text, first.id),
            Some(&alice),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(delete_res.status(), StatusCode::NO_CONTENT);
    let bob_after_delete: Vec<ChannelReadState> = read_json(
        test.app
            .clone()
            .oneshot(request(
                "GET",
                "/api/v1/read-states".into(),
                Some(&bob),
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        bob_after_delete
            .iter()
            .find(|state| state.channel_id == test.text)
            .unwrap(),
        &ChannelReadState {
            channel_id: test.text,
            last_read_seq: "0".into(),
            latest_seq: "3".into(),
            unread_count: 1,
            first_unread_seq: Some("2".into()),
        }
    );

    // Mark read clamps to channel head and is monotonic (cannot rewind).
    let clamped: ChannelReadState = read_json(
        mark_read_request(
            &test.app,
            test.text,
            Some(&bob),
            serde_json::json!({"last_read_seq": "999"}),
        )
        .await,
    )
    .await;
    assert_eq!(
        clamped,
        ChannelReadState {
            channel_id: test.text,
            last_read_seq: "3".into(),
            latest_seq: "3".into(),
            unread_count: 0,
            first_unread_seq: None,
        }
    );
    let rewind: ChannelReadState = read_json(
        mark_read_request(
            &test.app,
            test.text,
            Some(&bob),
            serde_json::json!({"last_read_seq": "1"}),
        )
        .await,
    )
    .await;
    assert_eq!(rewind.last_read_seq, "3");

    // Validation and authorization checks.
    assert_error(
        test.app
            .clone()
            .oneshot(request("GET", "/api/v1/read-states".into(), None, None))
            .await
            .unwrap(),
        StatusCode::UNAUTHORIZED,
        ErrorCode::SessionInvalid,
    )
    .await;
    assert_error(
        mark_read_request(
            &test.app,
            test.voice,
            Some(&bob),
            serde_json::json!({"last_read_seq": "0"}),
        )
        .await,
        StatusCode::FORBIDDEN,
        ErrorCode::ChannelNotText,
    )
    .await;
    assert_error(
        mark_read_request(
            &test.app,
            Uuid::new_v4(),
            Some(&bob),
            serde_json::json!({"last_read_seq": "0"}),
        )
        .await,
        StatusCode::NOT_FOUND,
        ErrorCode::ChannelNotFound,
    )
    .await;
    for invalid in [
        serde_json::json!({"last_read_seq": "01"}),
        serde_json::json!({"last_read_seq": "-1"}),
        serde_json::json!({"last_read_seq": "abc"}),
        serde_json::json!({"last_read_seq": "1", "extra": true}),
    ] {
        assert_error(
            mark_read_request(&test.app, test.text, Some(&bob), invalid).await,
            StatusCode::BAD_REQUEST,
            ErrorCode::InvalidRequest,
        )
        .await;
    }

    // Read state persists across database reopen.
    test.pool.close().await;
    let reopened = http::router(Database::open(&test.config).await.unwrap(), &test.config)
        .await
        .unwrap();
    let bob_reopened: Vec<ChannelReadState> = read_json(
        reopened
            .clone()
            .oneshot(request(
                "GET",
                "/api/v1/read-states".into(),
                Some(&bob),
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        bob_reopened
            .iter()
            .find(|state| state.channel_id == test.text)
            .unwrap()
            .last_read_seq,
        "3"
    );
}

#[tokio::test]
async fn read_states_migration_seeds_existing_users_as_caught_up() {
    let directory = TempDir::new().unwrap();
    let config = config(&directory);
    tokio::fs::write(&config.seed_path, SEED).await.unwrap();
    let pool = SqlitePool::connect_with(
        SqliteConnectOptions::new()
            .filename(&config.db_path)
            .create_if_missing(true),
    )
    .await
    .unwrap();
    let mut previous = sqlx::migrate!();
    previous
        .migrations
        .to_mut()
        .retain(|migration| migration.version < 9);
    previous.run(&pool).await.unwrap();

    let alice = new_user(&pool, "Алиса").await;
    let bob = new_user(&pool, "Боб").await;
    let alice_id = auth::session_user(&pool, &alice).await.unwrap().unwrap().id;
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channels (id, slug, name, kind, position, last_message_seq)
         VALUES (?, 'legacy', 'Legacy', 'text', 1, 2)",
    )
    .bind(channel.to_string())
    .execute(&pool)
    .await
    .unwrap();
    for seq in 1..=2 {
        sqlx::query(
            "INSERT INTO messages (id, channel_id, author_id, client_message_id, seq, body, created_at)
             VALUES (?, ?, ?, ?, ?, 'old', 1)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(channel.to_string())
        .bind(alice_id.to_string())
        .bind(Uuid::new_v4().to_string())
        .bind(seq)
        .execute(&pool)
        .await
        .unwrap();
    }
    pool.close().await;

    let database = Database::open(&config).await.unwrap();
    let app = http::router(database, &config).await.unwrap();
    let bob_states: Vec<ChannelReadState> = read_json(
        app.clone()
            .oneshot(request(
                "GET",
                "/api/v1/read-states".into(),
                Some(&bob),
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        bob_states
            .iter()
            .find(|state| state.channel_id == channel)
            .unwrap(),
        &ChannelReadState {
            channel_id: channel,
            last_read_seq: "2".into(),
            latest_seq: "2".into(),
            unread_count: 0,
            first_unread_seq: None,
        }
    );

    // Messages arriving after migration are unread for Bob.
    assert_eq!(
        send(&app, channel, &alice, Uuid::new_v4(), "после миграции")
            .await
            .status(),
        StatusCode::CREATED
    );
    let bob_after: Vec<ChannelReadState> = read_json(
        app.clone()
            .oneshot(request(
                "GET",
                "/api/v1/read-states".into(),
                Some(&bob),
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        bob_after
            .iter()
            .find(|state| state.channel_id == channel)
            .unwrap(),
        &ChannelReadState {
            channel_id: channel,
            last_read_seq: "2".into(),
            latest_seq: "3".into(),
            unread_count: 1,
            first_unread_seq: Some("3".into()),
        }
    );
}

#[tokio::test]
async fn channel_pins_are_capped_and_repinning_remains_idempotent() {
    let test = TestServer::new().await;
    let mut ids = Vec::with_capacity(MAX_CHANNEL_PINS + 1);
    for index in 0..=MAX_CHANNEL_PINS {
        if index > 0 && index % 5 == 0 {
            sqlx::query("DELETE FROM message_send_rate")
                .execute(&test.pool)
                .await
                .unwrap();
        }
        let message: Message = read_json(
            send(
                &test.app,
                test.text,
                &test.token,
                Uuid::new_v4(),
                &format!("msg-{index}"),
            )
            .await,
        )
        .await;
        ids.push(message.id);
    }
    let pin = |id: Uuid, method: &str| {
        test.app.clone().oneshot(request(
            method,
            format!("/api/v1/channels/{}/messages/{id}/pin", test.text),
            Some(&test.token),
            None,
        ))
    };
    for &id in &ids[..MAX_CHANNEL_PINS] {
        assert_eq!(pin(id, "POST").await.unwrap().status(), StatusCode::OK);
    }
    // Re-pinning an already-pinned message stays idempotent at the cap.
    assert_eq!(pin(ids[0], "POST").await.unwrap().status(), StatusCode::OK);

    // Pinning beyond MAX_CHANNEL_PINS is rejected with 400 INVALID_REQUEST.
    assert_error(
        pin(ids[MAX_CHANNEL_PINS], "POST").await.unwrap(),
        StatusCode::BAD_REQUEST,
        ErrorCode::InvalidRequest,
    )
    .await;

    let listed: Vec<Message> = read_json(
        test.app
            .clone()
            .oneshot(request(
                "GET",
                format!("/api/v1/channels/{}/pins", test.text),
                Some(&test.token),
                None,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(listed.len(), MAX_CHANNEL_PINS);

    // Unpinning one message frees a slot for the next pin.
    assert_eq!(
        pin(ids[0], "DELETE").await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        pin(ids[MAX_CHANNEL_PINS], "POST").await.unwrap().status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn external_message_images_migrate_legacy_blobs_and_clean_up_files() {
    let directory = TempDir::new().unwrap();
    let cfg = config(&directory);
    tokio::fs::write(&cfg.seed_path, SEED).await.unwrap();

    // Build a pre-migration-12 database with an inline message_images.contents BLOB.
    let pool = SqlitePool::connect_with(
        SqliteConnectOptions::new()
            .filename(&cfg.db_path)
            .create_if_missing(true),
    )
    .await
    .unwrap();
    let mut previous = sqlx::migrate!();
    previous
        .migrations
        .to_mut()
        .retain(|migration| migration.version < 12);
    previous.run(&pool).await.unwrap();

    let token = new_user(&pool, "Лена").await;
    let author_id = auth::session_user(&pool, &token).await.unwrap().unwrap().id;
    let channel_id = Uuid::new_v4();
    let message_id = Uuid::new_v4();
    let legacy_image_id = Uuid::new_v4();
    let mut png_bytes = Cursor::new(Vec::new());
    DynamicImage::new_rgb8(2, 2)
        .write_to(&mut png_bytes, ImageFormat::Png)
        .unwrap();
    let png_bytes = png_bytes.into_inner();
    sqlx::query(
        "INSERT INTO channels (id, slug, name, kind, position, last_message_seq)
         VALUES (?, 'legacy-media', 'Legacy Media', 'text', 1, 1)",
    )
    .bind(channel_id.to_string())
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO messages (id, channel_id, author_id, client_message_id, seq, body, created_at, original_images_hash)
         VALUES (?, ?, ?, ?, 1, '', 1, ?)",
    )
    .bind(message_id.to_string())
    .bind(channel_id.to_string())
    .bind(author_id.to_string())
    .bind(Uuid::new_v4().to_string())
    .bind(&Sha256::digest(&png_bytes)[..])
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO message_images (id, message_id, position, mime, width, height, contents)
         VALUES (?, ?, 0, 'image/png', 2, 2, ?)",
    )
    .bind(legacy_image_id.to_string())
    .bind(message_id.to_string())
    .bind(&png_bytes)
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    // Opening Database runs migration 12 + migrates legacy BLOB to media/<id> and nulls contents.
    let db = Database::open(&cfg).await.unwrap();
    let media_dir = db.media_dir.clone();
    let db_pool = db.pool.clone();
    let legacy_file = media_dir.join(legacy_image_id.to_string());
    assert!(legacy_file.is_file());
    assert_eq!(tokio::fs::read(&legacy_file).await.unwrap(), png_bytes);
    let stored_blob: Option<Vec<u8>> =
        sqlx::query_scalar("SELECT contents FROM message_images WHERE id = ?")
            .bind(legacy_image_id.to_string())
            .fetch_one(&db_pool)
            .await
            .unwrap();
    assert!(stored_blob.is_none());

    // Orphaned file is removed by prune_orphaned_media without affecting referenced files.
    let orphan_file = media_dir.join(Uuid::new_v4().to_string());
    tokio::fs::write(&orphan_file, b"orphan").await.unwrap();
    assert_eq!(db.prune_orphaned_media().await.unwrap(), 1);
    assert!(!orphan_file.exists());
    assert!(legacy_file.is_file());

    let app = http::router(db, &cfg).await.unwrap();
    let fetched = app
        .clone()
        .oneshot(request(
            "GET",
            format!("/api/v1/message-images/{legacy_image_id}"),
            Some(&token),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(fetched.status(), StatusCode::OK);
    assert_eq!(
        to_bytes(fetched.into_body(), 64 * 1024)
            .await
            .unwrap()
            .as_ref(),
        png_bytes.as_slice()
    );

    // Uploading a new image writes to disk with contents = NULL, and deleting removes the file.
    let created: Message = read_json(
        app.clone()
            .oneshot(request(
                "POST",
                path(channel_id, ""),
                Some(&token),
                Some(SendMessageRequest {
                    client_message_id: Uuid::new_v4(),
                    body: String::new(),
                    reply_to_id: None,
                    images: Some(vec![STANDARD.encode(&png_bytes)]),
                }),
            ))
            .await
            .unwrap(),
    )
    .await;
    let new_image_id = created.images.unwrap()[0].id;
    let new_file = media_dir.join(new_image_id.to_string());
    assert!(new_file.is_file());
    let new_blob: Option<Vec<u8>> =
        sqlx::query_scalar("SELECT contents FROM message_images WHERE id = ?")
            .bind(new_image_id.to_string())
            .fetch_one(&db_pool)
            .await
            .unwrap();
    assert!(new_blob.is_none());

    assert_eq!(
        app.clone()
            .oneshot(request(
                "DELETE",
                path(channel_id, &format!("/{}", created.id)),
                Some(&token),
                None,
            ))
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert!(!new_file.exists());

    // Deleting the channel removes remaining message image files on disk.
    assert!(
        auth::set_role(&db_pool, author_id, Role::Admin)
            .await
            .unwrap()
    );
    assert_eq!(
        app.clone()
            .oneshot(request(
                "DELETE",
                format!("/api/v1/channels/{channel_id}"),
                Some(&token),
                None,
            ))
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert!(!legacy_file.exists());
}

#[tokio::test]
async fn unread_query_uses_covering_index_and_reads_bypass_active_writer_lock() {
    let test = TestServer::new().await;
    let bob = new_user(&test.pool, "Боб").await;
    let bob_id = auth::session_user(&test.pool, &bob)
        .await
        .unwrap()
        .unwrap()
        .id;
    send(&test.app, test.text, &test.token, Uuid::new_v4(), "hello").await;

    let plan: Vec<(i64, i64, i64, String)> = sqlx::query_as(
        "EXPLAIN QUERY PLAN
         SELECT
            c.id AS channel_id,
            COALESCE(rs.last_read_seq, 0) AS last_read_seq,
            c.last_message_seq AS latest_seq,
            COUNT(m.seq) AS unread_count,
            MIN(m.seq) AS first_unread_seq
         FROM channels AS c
         LEFT JOIN channel_read_states AS rs
           ON rs.channel_id = c.id AND rs.user_id = ?
         LEFT JOIN messages AS m
           ON m.channel_id = c.id
          AND m.seq > COALESCE(rs.last_read_seq, 0)
          AND m.author_id != ?
          AND m.is_pin_notice = 0
         WHERE c.kind = 'text'
         GROUP BY c.id
         ORDER BY c.position, c.id",
    )
    .bind(bob_id.to_string())
    .bind(bob_id.to_string())
    .fetch_all(&test.pool)
    .await
    .unwrap();
    let details: Vec<&str> = plan
        .iter()
        .map(|(_, _, _, detail)| detail.as_str())
        .collect();
    assert!(
        details
            .iter()
            .any(|detail| detail.contains("COVERING INDEX idx_messages_unread")),
        "expected covering index idx_messages_unread in plan: {details:?}"
    );

    // Hold the single writer connection in BEGIN IMMEDIATE; WAL reads, /health/ready, and no-op mark_read must still succeed without blocking.
    let writer_lock = test.pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
    let ready = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        test.app
            .clone()
            .oneshot(Request::get("/health/ready").body(Body::empty()).unwrap()),
    )
    .await
    .expect("/health/ready must not block behind writer")
    .unwrap();
    assert_eq!(ready.status(), StatusCode::NO_CONTENT);

    let read_states_res = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        test.app.clone().oneshot(request(
            "GET",
            "/api/v1/read-states".into(),
            Some(&bob),
            None,
        )),
    )
    .await
    .expect("GET /read-states must not block behind writer")
    .unwrap();
    assert_eq!(read_states_res.status(), StatusCode::OK);

    let noop_mark = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        mark_read_request(
            &test.app,
            test.text,
            Some(&bob),
            serde_json::json!({"last_read_seq": "0"}),
        ),
    )
    .await
    .expect("no-op mark_read must short-circuit on read pool without waiting on writer lock");
    assert_eq!(noop_mark.status(), StatusCode::OK);
    writer_lock.rollback().await.unwrap();
}

#[tokio::test]
async fn send_message_rejects_voice_channel_and_rate_limit_before_decoding_images() {
    let test = TestServer::new().await;
    let corrupt_image = STANDARD.encode(b"not-an-image");

    // Corrupt image sent to a voice channel returns 403 CHANNEL_NOT_TEXT (pre-decode check).
    let voice_reply = test
        .app
        .clone()
        .oneshot(request(
            "POST",
            path(test.voice, ""),
            Some(&test.token),
            Some(SendMessageRequest {
                client_message_id: Uuid::new_v4(),
                body: String::new(),
                reply_to_id: None,
                images: Some(vec![corrupt_image.clone()]),
            }),
        ))
        .await
        .unwrap();
    assert_error(
        voice_reply,
        StatusCode::FORBIDDEN,
        ErrorCode::ChannelNotText,
    )
    .await;

    // Exhaust the 5-message rate window, then a 6th message with a corrupt image returns 429 RATE_LIMITED before pixel decode.
    for index in 0..5 {
        assert_eq!(
            send(
                &test.app,
                test.text,
                &test.token,
                Uuid::new_v4(),
                &format!("burst-{index}")
            )
            .await
            .status(),
            StatusCode::CREATED
        );
    }
    let limited_image = test
        .app
        .clone()
        .oneshot(request(
            "POST",
            path(test.text, ""),
            Some(&test.token),
            Some(SendMessageRequest {
                client_message_id: Uuid::new_v4(),
                body: String::new(),
                reply_to_id: None,
                images: Some(vec![corrupt_image]),
            }),
        ))
        .await
        .unwrap();
    assert_error(
        limited_image,
        StatusCode::TOO_MANY_REQUESTS,
        ErrorCode::RateLimited,
    )
    .await;
}
