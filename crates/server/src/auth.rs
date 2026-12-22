use crate::{now_ms, profiles, utc_iso};
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use protocol::auth::{AccountProfile, RedeemRequest, Role, SessionGrant, User};
use sha2::{Digest, Sha256};
use sqlx::{Executor, QueryBuilder, Sqlite, SqlitePool};
use std::collections::HashMap;
use uuid::Uuid;

const SESSION_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1_000;

struct Secret {
    value: String,
    hash: [u8; 32],
}

impl Secret {
    fn generate() -> Result<Self> {
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes)?;
        Ok(Self {
            value: URL_SAFE_NO_PAD.encode(bytes),
            hash: Sha256::digest(bytes).into(),
        })
    }

    fn hash_input(value: &str) -> Option<[u8; 32]> {
        if value.len() != 43 {
            return None;
        }
        let mut bytes = [0; 32];
        let size = URL_SAFE_NO_PAD.decode_slice(value, &mut bytes).ok()?;
        (size == bytes.len()).then(|| Sha256::digest(bytes).into())
    }
}

pub enum InviteFor {
    Registration { uses: u32 },
    DeviceLogin { user_id: Uuid },
}

pub async fn issue_code(pool: &SqlitePool, invite: InviteFor, ttl_minutes: u32) -> Result<String> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let code = issue_in(&mut tx, invite, ttl_minutes, None).await?;
    tx.commit().await?;
    Ok(code)
}

pub(crate) async fn issue_in(
    conn: &mut sqlx::SqliteConnection,
    invite: InviteFor,
    ttl_minutes: u32,
    issuer: Option<Uuid>,
) -> Result<String> {
    ensure!(
        (1..=43_200).contains(&ttl_minutes),
        "code lifetime must be 1–43200 minutes"
    );
    let (purpose, target_user_id, uses) = match invite {
        InviteFor::Registration { uses } => {
            ensure!(
                (1..=1_000).contains(&uses),
                "invitation uses must be 1–1000"
            );
            ("registration", None, uses)
        }
        InviteFor::DeviceLogin { user_id } => ("device_login", Some(user_id.to_string()), 1),
    };
    if let Some(user_id) = &target_user_id {
        let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE id = ?)")
            .bind(user_id)
            .fetch_one(&mut *conn)
            .await?;
        ensure!(exists, "unknown user");
    }
    let id = Uuid::new_v4().to_string();
    let secret = Secret::generate()?;
    let now = now_ms();
    sqlx::query(
        "INSERT INTO invite_codes (id, secret_hash, purpose, target_user_id, max_uses, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(secret.hash.as_slice())
    .bind(purpose)
    .bind(target_user_id)
    .bind(i64::from(uses))
    .bind(now)
    .bind(now + i64::from(ttl_minutes) * 60_000)
    .execute(&mut *conn)
    .await?;
    if let Some(issuer) = issuer {
        sqlx::query("UPDATE invite_codes SET created_by=? WHERE id=?")
            .bind(issuer.to_string())
            .bind(id)
            .execute(conn)
            .await?;
    }
    Ok(secret.value)
}

#[derive(Debug, thiserror::Error)]
pub enum RedeemError {
    #[error("invalid request")]
    InvalidRequest,
    #[error("invalid access code")]
    InvalidCode,
    #[error("nickname already taken")]
    NicknameTaken,
    #[error("invalid avatar")]
    InvalidAvatar,
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

impl From<sqlx::Error> for RedeemError {
    fn from(error: sqlx::Error) -> Self {
        Self::Internal(error.into())
    }
}

pub async fn redeem(
    pool: &SqlitePool,
    request: RedeemRequest,
) -> Result<SessionGrant, RedeemError> {
    redeem_with_pools(pool, pool, request).await
}

pub(crate) async fn redeem_with_pools(
    read_pool: &SqlitePool,
    write_pool: &SqlitePool,
    request: RedeemRequest,
) -> Result<SessionGrant, RedeemError> {
    let code = match &request {
        RedeemRequest::Registration { code, .. } | RedeemRequest::DeviceLogin { code } => code,
    };
    let code_hash = Secret::hash_input(code).ok_or(RedeemError::InvalidCode)?;
    let (purpose, pending_registration) = match request {
        RedeemRequest::Registration {
            nickname,
            display_name,
            status,
            bio,
            avatar_png,
            ..
        } => {
            let nickname =
                profiles::normalize_nickname(&nickname).map_err(|_| RedeemError::InvalidRequest)?;
            let text = profiles::ProfileText::parse(display_name, status, bio)
                .map_err(|_| RedeemError::InvalidRequest)?;
            ("registration", Some((nickname, text, avatar_png)))
        }
        RedeemRequest::DeviceLogin { .. } => ("device_login", None),
    };
    // Verify the invite code exists and is active before spending CPU/RAM decoding an avatar.
    let code_active: bool = sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM invite_codes
            WHERE secret_hash = ? AND purpose = ? AND revoked_at IS NULL
              AND expires_at > ? AND use_count < max_uses
        )",
    )
    .bind(code_hash.as_slice())
    .bind(purpose)
    .bind(now_ms())
    .fetch_one(read_pool)
    .await?;
    if !code_active {
        return Err(RedeemError::InvalidCode);
    }
    let profile = match pending_registration {
        Some((nickname, text, avatar_png)) => {
            let avatar = match avatar_png {
                Some(png) => Some(profiles::Avatar::decode(png).await.map_err(
                    |error| match error {
                        profiles::InputError::Internal(error) => {
                            RedeemError::Internal(error.into())
                        }
                        _ => RedeemError::InvalidAvatar,
                    },
                )?),
                None => None,
            };
            Some((nickname, text, avatar))
        }
        None => None,
    };
    let token = Secret::generate()?;
    let mut transaction = write_pool.begin_with("BEGIN IMMEDIATE").await?;
    let now = now_ms();
    let expires = now + SESSION_TTL_MS;
    let grant = SessionGrant {
        token: token.value,
        expires_at: utc_iso(expires)?,
    };
    let target: Option<String> = sqlx::query_scalar(
        "UPDATE invite_codes SET use_count = use_count + 1
         WHERE secret_hash = ? AND purpose = ? AND revoked_at IS NULL
           AND expires_at > ? AND use_count < max_uses
         RETURNING target_user_id",
    )
    .bind(code_hash.as_slice())
    .bind(purpose)
    .bind(now)
    .fetch_optional(&mut *transaction)
    .await?
    .ok_or(RedeemError::InvalidCode)?;
    let user_id = if let Some((nickname, text, avatar)) = profile {
        let id = Uuid::new_v4().to_string();
        let inserted = sqlx::query(
            "INSERT INTO users (id, nickname, display_name, status, bio, avatar_id, avatar_png, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(nickname) DO NOTHING",
        )
            .bind(&id)
            .bind(&nickname)
            .bind(text.display_name.as_deref().unwrap_or(&nickname))
            .bind(text.status)
            .bind(text.bio)
            .bind(avatar.as_ref().map(|avatar| avatar.id.as_str()))
            .bind(avatar.as_ref().map(|avatar| avatar.png.as_slice()))
            .bind(now)
            .execute(&mut *transaction)
            .await?;
        if inserted.rows_affected() == 0 {
            return Err(RedeemError::NicknameTaken);
        }
        crate::read_states::seed_for_new_user(&mut transaction, &id, now).await?;
        id
    } else {
        target.ok_or(RedeemError::InvalidCode)?
    };
    sqlx::query(
        "INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(token.hash.as_slice())
    .bind(now)
    .bind(expires)
    .execute(&mut *transaction)
    .await?;
    transaction.commit().await?;
    Ok(grant)
}

pub async fn session_user<'e>(
    executor: impl Executor<'e, Database = Sqlite>,
    token: &str,
) -> Result<Option<User>> {
    Ok(active_session(executor, token).await?.map(|(_, user)| user))
}

pub(crate) async fn session_role<'e>(
    executor: impl Executor<'e, Database = Sqlite>,
    token: &str,
) -> Result<Option<Role>> {
    Ok(session_identity(executor, token)
        .await?
        .map(|(_, role)| role))
}

pub(crate) async fn session_identity<'e>(
    executor: impl Executor<'e, Database = Sqlite>,
    token: &str,
) -> Result<Option<(User, Role)>> {
    let Some(token_hash) = Secret::hash_input(token) else {
        return Ok(None);
    };
    let row: Option<(String, String, Option<String>, String)> = sqlx::query_as(
        "SELECT users.id, users.display_name, users.avatar_id, users.role FROM sessions
         INNER JOIN users ON sessions.user_id = users.id
         WHERE token_hash = ? AND expires_at > ? AND revoked_at IS NULL",
    )
    .bind(token_hash.as_slice())
    .bind(now_ms())
    .fetch_optional(executor)
    .await?;
    row.map(|(id, display_name, avatar_id, role)| {
        Ok((
            to_user(id, display_name, avatar_id)?,
            role.parse().map_err(anyhow::Error::msg)?,
        ))
    })
    .transpose()
}

pub(crate) async fn active_session<'e>(
    executor: impl Executor<'e, Database = Sqlite>,
    token: &str,
) -> Result<Option<(Uuid, User)>> {
    let Some(token_hash) = Secret::hash_input(token) else {
        return Ok(None);
    };
    let row: Option<(String, String, String, Option<String>)> = sqlx::query_as(
        "SELECT sessions.id, users.id, users.display_name, users.avatar_id FROM sessions
         INNER JOIN users ON sessions.user_id = users.id
         WHERE token_hash = ? AND expires_at > ? AND revoked_at IS NULL",
    )
    .bind(token_hash.as_slice())
    .bind(now_ms())
    .fetch_optional(executor)
    .await?;
    row.map(|(session, user, name, avatar)| Ok((session.parse()?, to_user(user, name, avatar)?)))
        .transpose()
}

pub(crate) async fn session_users(pool: &SqlitePool, ids: &[Uuid]) -> Result<HashMap<Uuid, User>> {
    let mut users = HashMap::new();
    let now = now_ms();
    for batch in ids.chunks(250) {
        let mut query = QueryBuilder::new(
            "SELECT sessions.id, users.id, users.display_name, users.avatar_id FROM sessions
             INNER JOIN users ON sessions.user_id = users.id
             WHERE sessions.revoked_at IS NULL AND sessions.expires_at > ",
        );
        query.push_bind(now);
        query.push(" AND sessions.id IN (");
        {
            let mut list = query.separated(", ");
            for id in batch {
                list.push_bind(id.to_string());
            }
        }
        query.push(")");
        for (session, user, name, avatar) in query
            .build_query_as::<(String, String, String, Option<String>)>()
            .fetch_all(pool)
            .await?
        {
            users.insert(session.parse()?, to_user(user, name, avatar)?);
        }
    }
    Ok(users)
}

pub async fn logout(pool: &SqlitePool, token: &str) -> Result<bool> {
    Ok(logout_session(pool, token).await?.is_some())
}

pub(crate) async fn logout_session(pool: &SqlitePool, token: &str) -> Result<Option<Uuid>> {
    let Some(token_hash) = Secret::hash_input(token) else {
        return Ok(None);
    };
    let now = now_ms();
    let session_id: Option<String> = sqlx::query_scalar(
        "UPDATE sessions SET revoked_at = ?
         WHERE token_hash = ? AND expires_at > ? AND revoked_at IS NULL
         RETURNING id",
    )
    .bind(now)
    .bind(token_hash.as_slice())
    .bind(now)
    .fetch_optional(pool)
    .await?;
    session_id.map(|id| Ok(id.parse()?)).transpose()
}

pub async fn revoke_session(pool: &SqlitePool, id: Uuid) -> Result<bool> {
    Ok(
        sqlx::query("UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?")
            .bind(now_ms())
            .bind(id.to_string())
            .execute(pool)
            .await?
            .rows_affected()
            != 0,
    )
}

pub(crate) fn to_user(id: String, display_name: String, avatar_id: Option<String>) -> Result<User> {
    Ok(User {
        id: Uuid::parse_str(&id)?,
        display_name,
        avatar_id: avatar_id.map(|id| id.parse()).transpose()?,
    })
}

pub async fn users(pool: &SqlitePool) -> Result<Vec<AccountProfile>> {
    profiles::list(pool).await
}

pub async fn set_role(pool: &SqlitePool, user_id: Uuid, role: Role) -> Result<bool> {
    Ok(
        sqlx::query("UPDATE users SET role = ? WHERE id = ? AND deleted_at IS NULL")
            .bind(role.as_str())
            .bind(user_id.to_string())
            .execute(pool)
            .await?
            .rows_affected()
            != 0,
    )
}

#[derive(sqlx::FromRow)]
pub struct SessionRecord {
    pub id: String,
    pub expires_at: i64,
    pub revoked_at: Option<i64>,
}

pub async fn sessions(pool: &SqlitePool, user_id: Uuid) -> Result<Vec<SessionRecord>> {
    Ok(sqlx::query_as(
        "SELECT id, expires_at, revoked_at FROM sessions WHERE user_id = ? ORDER BY created_at, id",
    )
    .bind(user_id.to_string())
    .fetch_all(pool)
    .await?)
}
