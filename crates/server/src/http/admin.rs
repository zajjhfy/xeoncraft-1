use super::{ApiFailure, AppState, bearer};
use crate::{auth, now_ms, profiles, read_states, utc_iso};
use axum::{
    Json,
    extract::{State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode},
};
use protocol::{
    ErrorCode,
    admin::{AccessToken, AdminAction, AdminResult, AdminSnapshot, TokenKind, TokenStatus},
    auth::Role,
};
use sqlx::SqliteConnection;
use uuid::Uuid;

fn forbidden(code: ErrorCode) -> ApiFailure {
    ApiFailure::new(StatusCode::FORBIDDEN, code)
}

async fn actor(
    conn: &mut SqliteConnection,
    headers: &HeaderMap,
) -> Result<(Uuid, Role), ApiFailure> {
    let (user, role) = auth::session_identity(conn, bearer(headers)?)
        .await
        .map_err(ApiFailure::internal)?
        .ok_or_else(ApiFailure::session_invalid)?;
    if !role.is_admin() {
        return Err(forbidden(ErrorCode::AdminRequired));
    }
    Ok((user.id, role))
}

#[derive(sqlx::FromRow)]
struct TokenRow {
    id: String,
    purpose: String,
    target_user_id: Option<String>,
    created_by: Option<String>,
    created_at: i64,
    expires_at: i64,
    revoked_at: Option<i64>,
    use_count: u32,
    max_uses: u32,
}

impl TokenRow {
    fn into_token(self, now: i64) -> anyhow::Result<AccessToken> {
        Ok(AccessToken {
            id: self.id.parse()?,
            kind: match self.purpose.as_str() {
                "registration" => TokenKind::Registration,
                "device_login" => TokenKind::DeviceLogin,
                "session" => TokenKind::Session,
                _ => anyhow::bail!("unknown token type"),
            },
            user_id: self.target_user_id.map(|s| s.parse()).transpose()?,
            created_by: self.created_by.map(|s| s.parse()).transpose()?,
            created_at: utc_iso(self.created_at)?,
            expires_at: utc_iso(self.expires_at)?,
            status: if self.revoked_at.is_some() {
                TokenStatus::Revoked
            } else if self.use_count >= self.max_uses {
                TokenStatus::Used
            } else if self.expires_at <= now {
                TokenStatus::Expired
            } else {
                TokenStatus::Active
            },
            use_count: self.use_count,
            max_uses: self.max_uses,
        })
    }
}

pub(super) async fn snapshot(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<AdminSnapshot>, ApiFailure> {
    let mut tx = state
        .db
        .read_pool
        .begin()
        .await
        .map_err(ApiFailure::internal)?;
    let (_, role) = actor(&mut tx, &headers).await?;
    let users = profiles::list(&mut *tx)
        .await
        .map_err(ApiFailure::internal)?;
    let now = now_ms();
    let tokens = sqlx::query_as::<_, TokenRow>(
        "SELECT id, purpose, target_user_id, created_by, created_at, expires_at, revoked_at, use_count, max_uses
         FROM invite_codes WHERE ? OR NOT EXISTS (
            SELECT 1 FROM users WHERE role='founder' AND id IN (target_user_id, created_by))
         UNION ALL
         SELECT sessions.id, 'session', user_id, NULL, sessions.created_at, expires_at, revoked_at, 0, 1
         FROM sessions JOIN users ON users.id = user_id WHERE ? OR users.role != 'founder'
         ORDER BY created_at DESC"
    ).bind(role == Role::Founder).bind(role == Role::Founder)
        .fetch_all(&mut *tx).await.map_err(ApiFailure::internal)?
        .into_iter().map(|row| row.into_token(now)).collect::<anyhow::Result<_>>().map_err(ApiFailure::internal)?;
    Ok(Json(AdminSnapshot {
        users,
        connected: state.realtime.connected(),
        tokens,
    }))
}

fn founder(role: Role) -> Result<(), ApiFailure> {
    if role != Role::Founder {
        return Err(forbidden(ErrorCode::FounderRequired));
    }
    Ok(())
}

async fn target(conn: &mut SqliteConnection, id: Uuid, role: Role) -> Result<Role, ApiFailure> {
    let profile = profiles::get(conn, id)
        .await
        .map_err(ApiFailure::internal)?
        .ok_or_else(|| ApiFailure::new(StatusCode::NOT_FOUND, ErrorCode::ProfileNotFound))?;
    if role != Role::Founder && profile.role == Role::Founder {
        return Err(forbidden(ErrorCode::ProtectedAccount));
    }
    Ok(profile.role)
}

async fn issue(
    conn: &mut SqliteConnection,
    actor: Uuid,
    invite: auth::InviteFor,
    ttl: u32,
) -> Result<String, ApiFailure> {
    if !(1..=43200).contains(&ttl)
        || matches!(invite, auth::InviteFor::Registration { uses } if !(1..=1000).contains(&uses))
    {
        return Err(ApiFailure::invalid_request());
    }
    auth::issue_in(conn, invite, ttl, Some(actor))
        .await
        .map_err(ApiFailure::internal)
}

fn parse_id(id: String) -> Result<Uuid, ApiFailure> {
    id.parse().map_err(ApiFailure::internal)
}

pub(super) async fn apply(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<AdminAction>, JsonRejection>,
) -> Result<Json<AdminResult>, ApiFailure> {
    use AdminAction::*;
    let Json(action) = payload.map_err(|_| ApiFailure::invalid_request())?;
    let mut tx = state
        .db
        .pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiFailure::internal)?;
    let (me, role) = actor(&mut tx, &headers).await?;
    let now = now_ms();
    let mut revoked = Vec::new();
    let mut evicted_users = Vec::new();
    let mut revoked_session_owners: Vec<Uuid> = Vec::new();
    let mut secret = None;
    let missing = || ApiFailure::new(StatusCode::NOT_FOUND, ErrorCode::TokenNotFound);
    match action {
        CreateUser {
            nickname,
            display_name,
            status,
            bio,
            role: new_role,
        } => {
            founder(role)?;
            if new_role == Role::Founder {
                return Err(forbidden(ErrorCode::ProtectedAccount));
            }
            let nick = profiles::normalize_nickname(&nickname)
                .map_err(|_| ApiFailure::invalid_request())?;
            let text = profiles::ProfileText::parse(Some(display_name), Some(status), Some(bio))
                .map_err(|_| ApiFailure::invalid_request())?;
            let id = Uuid::new_v4().to_string();
            let result = sqlx::query(
                "INSERT INTO users (id, nickname, display_name, status, bio, role, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(nickname) DO NOTHING",
            )
            .bind(&id)
            .bind(&nick)
            .bind(text.display_name.unwrap_or_else(|| nick.clone()))
            .bind(text.status)
            .bind(text.bio)
            .bind(new_role.as_str())
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(ApiFailure::internal)?;
            if result.rows_affected() == 0 {
                return Err(ApiFailure::new(
                    StatusCode::CONFLICT,
                    ErrorCode::NicknameTaken,
                ));
            }
            read_states::seed_for_new_user(&mut tx, &id, now)
                .await
                .map_err(ApiFailure::internal)?;
        }
        EditUser {
            user_id,
            display_name,
            status,
            bio,
        } => {
            founder(role)?;
            target(&mut tx, user_id, role).await?;
            let text = profiles::ProfileText::parse(Some(display_name), Some(status), Some(bio))
                .map_err(|_| ApiFailure::invalid_request())?;
            sqlx::query(
                "UPDATE users SET display_name=COALESCE(?,nickname), status=?, bio=? WHERE id=?",
            )
            .bind(text.display_name)
            .bind(text.status)
            .bind(text.bio)
            .bind(user_id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(ApiFailure::internal)?;
        }
        SetRole {
            user_id,
            role: new_role,
        } => {
            founder(role)?;
            if new_role == Role::Founder || target(&mut tx, user_id, role).await? == Role::Founder {
                return Err(forbidden(ErrorCode::ProtectedAccount));
            }
            sqlx::query("UPDATE users SET role=? WHERE id=?")
                .bind(new_role.as_str())
                .bind(user_id.to_string())
                .execute(&mut *tx)
                .await
                .map_err(ApiFailure::internal)?;
        }
        Disconnect { user_id } | DeleteUser { user_id } => {
            let other = target(&mut tx, user_id, role).await?;
            if other == Role::Founder || (other == Role::Admin && role != Role::Founder) {
                return Err(forbidden(ErrorCode::ProtectedAccount));
            }
            let id = user_id.to_string();
            revoked = sqlx::query_scalar::<_, String>("UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL AND expires_at>? RETURNING id")
                .bind(now).bind(&id).bind(now).fetch_all(&mut *tx).await.map_err(ApiFailure::internal)?
                .into_iter().map(parse_id).collect::<Result<_,_>>()?;
            evicted_users.push(user_id);
            if matches!(action, DeleteUser { .. }) {
                sqlx::query("UPDATE invite_codes SET revoked_at=? WHERE (target_user_id=? OR created_by=?) AND revoked_at IS NULL")
                    .bind(now).bind(&id).bind(&id).execute(&mut *tx).await.map_err(ApiFailure::internal)?;
                // Preserve referential integrity for messages, replies and pins.
                sqlx::query("UPDATE users SET deleted_at=?, nickname='!'||id, display_name='Удалённый пользователь',
                    role='member', status=NULL, bio=NULL, avatar_id=NULL, avatar_png=NULL WHERE id=?")
                    .bind(now).bind(&id).execute(&mut *tx).await.map_err(ApiFailure::internal)?;
            }
        }
        Invite { uses, ttl_minutes } => {
            secret = Some(
                issue(
                    &mut tx,
                    me,
                    auth::InviteFor::Registration { uses },
                    ttl_minutes,
                )
                .await?,
            );
        }
        LoginCode {
            user_id,
            ttl_minutes,
        } => {
            target(&mut tx, user_id, role).await?;
            secret = Some(
                issue(
                    &mut tx,
                    me,
                    auth::InviteFor::DeviceLogin { user_id },
                    ttl_minutes,
                )
                .await?,
            );
        }
        RevokeCode { id } => {
            let protected: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE role='founder' AND users.id IN (target_user_id,created_by))
                 FROM invite_codes WHERE id=?").bind(id.to_string()).fetch_optional(&mut *tx).await.map_err(ApiFailure::internal)?.ok_or_else(missing)?;
            if protected && role != Role::Founder {
                return Err(forbidden(ErrorCode::ProtectedAccount));
            }
            sqlx::query("UPDATE invite_codes SET revoked_at=COALESCE(revoked_at,?) WHERE id=?")
                .bind(now)
                .bind(id.to_string())
                .execute(&mut *tx)
                .await
                .map_err(ApiFailure::internal)?;
        }
        RevokeSession { id } => {
            let owner: String = sqlx::query_scalar("SELECT user_id FROM sessions WHERE id=?")
                .bind(id.to_string())
                .fetch_optional(&mut *tx)
                .await
                .map_err(ApiFailure::internal)?
                .ok_or_else(missing)?;
            let owner_id = parse_id(owner)?;
            target(&mut tx, owner_id, role).await?;
            sqlx::query("UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE id=?")
                .bind(now)
                .bind(id.to_string())
                .execute(&mut *tx)
                .await
                .map_err(ApiFailure::internal)?;
            revoked.push(id);
            revoked_session_owners.push(owner_id);
        }
    }
    tx.commit().await.map_err(ApiFailure::internal)?;
    state.realtime.revoked(revoked.clone());
    for user_id in evicted_users {
        state.activities.evict_user(user_id, &state.realtime);
    }
    for &id in &revoked {
        state.activities.evict_session(id, &state.realtime);
    }
    for owner_id in revoked_session_owners {
        let has_other_session = auth::sessions(&state.db.read_pool, owner_id)
            .await
            .map(|rows| {
                let current_ms = now_ms();
                rows.iter()
                    .any(|r| r.revoked_at.is_none() && r.expires_at > current_ms)
            })
            .unwrap_or(false);
        if !has_other_session {
            state.activities.evict_user(owner_id, &state.realtime);
        }
    }
    if let Some(voice) = state.voice {
        for id in revoked {
            voice.evict_session(state.db.read_pool.clone(), id);
        }
    }
    state.realtime.profiles_changed();
    Ok(Json(AdminResult { secret }))
}
