use crate::{now_ms, utc_iso};
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use protocol::auth::{RedeemRequest, SessionGrant, User};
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
            .fetch_one(pool)
            .await?;
        ensure!(exists, "unknown user");
    }
    let secret = Secret::generate()?;
    let now = now_ms();
    sqlx::query(
        "INSERT INTO invite_codes (id, secret_hash, purpose, target_user_id, max_uses, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(secret.hash.as_slice())
    .bind(purpose)
    .bind(target_user_id)
    .bind(i64::from(uses))
    .bind(now)
    .bind(now + i64::from(ttl_minutes) * 60_000)
    .execute(pool)
    .await?;
    Ok(secret.value)
}

#[derive(Debug, thiserror::Error)]
pub enum RedeemError {
    #[error("invalid request")]
    InvalidRequest,
    #[error("invalid access code")]
    InvalidCode,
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
    let (purpose, code, name) = match &request {
        RedeemRequest::Registration { code, display_name } => {
            let name = display_name.trim();
            if !(1..=32).contains(&name.chars().count()) || name.chars().any(char::is_control) {
                return Err(RedeemError::InvalidRequest);
            }
            ("registration", code, Some(name))
        }
        RedeemRequest::DeviceLogin { code } => ("device_login", code, None),
    };
    let code_hash = Secret::hash_input(code).ok_or(RedeemError::InvalidCode)?;
    let token = Secret::generate()?;
    let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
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
    let user_id = if let Some(display_name) = name {
        let id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO users (id, display_name, created_at) VALUES (?, ?, ?)")
            .bind(&id)
            .bind(display_name)
            .bind(now)
            .execute(&mut *transaction)
            .await?;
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

pub(crate) async fn active_session<'e>(
    executor: impl Executor<'e, Database = Sqlite>,
    token: &str,
) -> Result<Option<(Uuid, User)>> {
    let Some(token_hash) = Secret::hash_input(token) else {
        return Ok(None);
    };
    let row: Option<(String, String, String)> = sqlx::query_as(
        "SELECT sessions.id, users.id, users.display_name FROM sessions
         INNER JOIN users ON sessions.user_id = users.id
         WHERE token_hash = ? AND expires_at > ? AND revoked_at IS NULL",
    )
    .bind(token_hash.as_slice())
    .bind(now_ms())
    .fetch_optional(executor)
    .await?;
    row.map(|(session, user, name)| Ok((Uuid::parse_str(&session)?, to_user((user, name))?)))
        .transpose()
}

pub(crate) async fn session_users(pool: &SqlitePool, ids: &[Uuid]) -> Result<HashMap<Uuid, User>> {
    let mut users = HashMap::new();
    for batch in ids.chunks(250) {
        let mut query = QueryBuilder::new(
            "SELECT sessions.id, users.id, users.display_name FROM sessions
             INNER JOIN users ON sessions.user_id = users.id WHERE sessions.id IN (",
        );
        {
            let mut list = query.separated(", ");
            for id in batch {
                list.push_bind(id.to_string());
            }
        }
        query.push(")");
        for (session, user, name) in query
            .build_query_as::<(String, String, String)>()
            .fetch_all(pool)
            .await?
        {
            users.insert(Uuid::parse_str(&session)?, to_user((user, name))?);
        }
    }
    Ok(users)
}

pub async fn logout(pool: &SqlitePool, token: &str) -> Result<bool> {
    let Some(token_hash) = Secret::hash_input(token) else {
        return Ok(false);
    };
    let now = now_ms();
    Ok(sqlx::query(
        "UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND expires_at > ? AND revoked_at IS NULL",
    )
    .bind(now).bind(token_hash.as_slice()).bind(now).execute(pool).await?.rows_affected() != 0)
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

fn to_user((id, display_name): (String, String)) -> Result<User> {
    Ok(User {
        id: Uuid::parse_str(&id)?,
        display_name,
    })
}

pub async fn users(pool: &SqlitePool) -> Result<Vec<User>> {
    sqlx::query_as::<_, (String, String)>(
        "SELECT id, display_name FROM users ORDER BY created_at, id",
    )
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(to_user)
    .collect()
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
