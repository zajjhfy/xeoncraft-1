use crate::{acquire_image_decode_permit, auth};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits, imageops::FilterType};
use protocol::auth::{
    AVATAR_SIZE, AccountProfile, AvatarUpdate, MAX_AVATAR_SOURCE_BYTES, MAX_BIO_LENGTH,
    MAX_DISPLAY_NAME_LENGTH, MAX_STATUS_LENGTH, MIN_AVATAR_DIMENSION, MemberSummary,
    UpdateProfileRequest,
};
use sqlx::{Executor, Sqlite, SqlitePool};
use std::io::Cursor;
use uuid::Uuid;

const MAX_AVATAR_BYTES: usize = MAX_AVATAR_SOURCE_BYTES;
const MAX_BASE64_BYTES: usize = MAX_AVATAR_BYTES.div_ceil(3) * 4;
const MAX_AVATAR_INPUT_SIDE: u32 = 8192;
const MAX_AVATAR_INPUT_PIXELS: u64 = 24 * 1024 * 1024;
const MAX_AVATAR_ALLOC_BYTES: u64 = 128 * 1024 * 1024;
pub(crate) const MAX_PROFILE_BODY_BYTES: usize = MAX_BASE64_BYTES + 16 * 1024;

#[derive(Debug, thiserror::Error)]
pub(crate) enum InputError {
    #[error("invalid profile text")]
    InvalidText,
    #[error("invalid avatar")]
    InvalidAvatar,
    #[error(transparent)]
    Internal(#[from] tokio::task::JoinError),
}

pub(crate) struct ProfileText {
    pub display_name: Option<String>,
    pub status: Option<String>,
    pub bio: Option<String>,
}

impl ProfileText {
    pub fn parse(
        display_name: Option<String>,
        status: Option<String>,
        bio: Option<String>,
    ) -> Result<Self, InputError> {
        Ok(Self {
            display_name: optional_text(display_name, MAX_DISPLAY_NAME_LENGTH, false)?,
            status: optional_text(status, MAX_STATUS_LENGTH, false)?,
            bio: optional_text(bio, MAX_BIO_LENGTH, true)?,
        })
    }
}

fn optional_text(
    text: Option<String>,
    max_length: usize,
    multiline: bool,
) -> Result<Option<String>, InputError> {
    let Some(text) = text else {
        return Ok(None);
    };
    let text = text.trim();
    if text.chars().count() > max_length
        || text
            .chars()
            .any(|c| c.is_control() && !(multiline && c == '\n'))
    {
        return Err(InputError::InvalidText);
    }
    Ok((!text.is_empty()).then(|| text.to_owned()))
}

pub(crate) fn normalize_nickname(value: &str) -> Result<String, InputError> {
    let value = value.trim();
    if !(3..=32).contains(&value.len())
        || !value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_')
    {
        return Err(InputError::InvalidText);
    }
    Ok(value.to_ascii_lowercase())
}

pub(crate) struct Avatar {
    pub id: String,
    pub png: Vec<u8>,
}

impl Avatar {
    pub async fn decode(base64: String) -> Result<Self, InputError> {
        if base64.len() > MAX_BASE64_BYTES {
            return Err(InputError::InvalidAvatar);
        }
        let permit = acquire_image_decode_permit().await;
        let png = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            normalize_avatar(&base64)
        })
        .await?
        .ok_or(InputError::InvalidAvatar)?;
        Ok(Self {
            id: Uuid::new_v4().to_string(),
            png,
        })
    }
}

fn is_animated_png(input: &[u8]) -> Option<bool> {
    let mut decoder = png::Decoder::new(Cursor::new(input));
    decoder.set_limits(png::Limits {
        bytes: MAX_AVATAR_ALLOC_BYTES as usize,
    });
    let reader = decoder.read_info().ok()?;
    Some(reader.info().animation_control.is_some())
}

fn is_animated_webp(input: &[u8]) -> Option<bool> {
    let decoder = image::codecs::webp::WebPDecoder::new(Cursor::new(input)).ok()?;
    Some(decoder.has_animation())
}

fn normalize_avatar(base64: &str) -> Option<Vec<u8>> {
    let input = STANDARD.decode(base64).ok()?;
    if input.len() > MAX_AVATAR_BYTES {
        return None;
    }
    let format = image::guess_format(&input).ok()?;
    match format {
        ImageFormat::Png => {
            if is_animated_png(&input)? {
                return None;
            }
        }
        ImageFormat::Jpeg => {}
        ImageFormat::WebP => {
            if is_animated_webp(&input)? {
                return None;
            }
        }
        _ => return None,
    }

    let mut reader = ImageReader::with_format(Cursor::new(&input), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_AVATAR_INPUT_SIDE);
    limits.max_image_height = Some(MAX_AVATAR_INPUT_SIDE);
    limits.max_alloc = Some(MAX_AVATAR_ALLOC_BYTES);
    reader.limits(limits);

    let mut decoder = reader.into_decoder().ok()?;
    let (raw_width, raw_height) = decoder.dimensions();
    if raw_width < MIN_AVATAR_DIMENSION
        || raw_height < MIN_AVATAR_DIMENSION
        || raw_width > MAX_AVATAR_INPUT_SIDE
        || raw_height > MAX_AVATAR_INPUT_SIDE
        || u64::from(raw_width) * u64::from(raw_height) > MAX_AVATAR_INPUT_PIXELS
        || decoder.total_bytes() > MAX_AVATAR_ALLOC_BYTES
    {
        return None;
    }
    let orientation = decoder.orientation().ok();
    let mut decoded = DynamicImage::from_decoder(decoder).ok()?;
    if let Some(orientation) = orientation {
        decoded.apply_orientation(orientation);
    }

    let width = decoded.width();
    let height = decoded.height();
    if width < MIN_AVATAR_DIMENSION || height < MIN_AVATAR_DIMENSION {
        return None;
    }

    let normalized = if (width, height) == (AVATAR_SIZE, AVATAR_SIZE) {
        decoded
    } else {
        let side = width.min(height);
        let x = (width - side) / 2;
        let y = (height - side) / 2;
        decoded.crop_imm(x, y, side, side).resize_exact(
            AVATAR_SIZE,
            AVATAR_SIZE,
            FilterType::Lanczos3,
        )
    };

    let mut output = Vec::new();
    normalized
        .write_to(&mut Cursor::new(&mut output), ImageFormat::Png)
        .ok()?;
    (output.len() <= MAX_AVATAR_BYTES).then_some(output)
}

#[derive(sqlx::FromRow)]
pub(crate) struct ProfileRow {
    id: String,
    display_name: String,
    avatar_id: Option<String>,
    nickname: String,
    role: String,
    status: Option<String>,
    bio: Option<String>,
}

impl ProfileRow {
    pub fn into_profile(self) -> anyhow::Result<AccountProfile> {
        Ok(AccountProfile {
            user: auth::to_user(self.id, self.display_name, self.avatar_id)?,
            nickname: self.nickname,
            role: self.role.parse().map_err(anyhow::Error::msg)?,
            status: self.status,
            bio: self.bio,
        })
    }
}

const PROFILE_COLUMNS: &str = "id, display_name, avatar_id, nickname, role, status, bio";

pub(crate) async fn get<'e>(
    executor: impl Executor<'e, Database = Sqlite>,
    id: Uuid,
) -> anyhow::Result<Option<AccountProfile>> {
    sqlx::query_as::<_, ProfileRow>(&format!(
        "SELECT {PROFILE_COLUMNS} FROM users WHERE id = ? AND deleted_at IS NULL"
    ))
    .bind(id.to_string())
    .fetch_optional(executor)
    .await?
    .map(ProfileRow::into_profile)
    .transpose()
}

pub(crate) async fn list<'e>(
    pool: impl Executor<'e, Database = Sqlite>,
) -> anyhow::Result<Vec<AccountProfile>> {
    sqlx::query_as::<_, ProfileRow>(&format!(
        "SELECT {PROFILE_COLUMNS} FROM users WHERE deleted_at IS NULL ORDER BY created_at, id"
    ))
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(ProfileRow::into_profile)
    .collect()
}

pub(crate) async fn members(pool: &SqlitePool) -> anyhow::Result<Vec<MemberSummary>> {
    sqlx::query_as::<_, (String, String, Option<String>, String, Option<String>)>(
        "SELECT id, display_name, avatar_id, nickname, status FROM users WHERE deleted_at IS NULL ORDER BY created_at, id",
    )
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(|(id, name, avatar, nickname, status)| {
        Ok(MemberSummary {
            user: auth::to_user(id, name, avatar)?,
            nickname: Some(nickname),
            status,
        })
    })
    .collect()
}

pub(crate) async fn avatar(pool: &SqlitePool, id: Uuid) -> anyhow::Result<Option<Vec<u8>>> {
    Ok(
        sqlx::query_scalar("SELECT avatar_png FROM users WHERE avatar_id = ?")
            .bind(id.to_string())
            .fetch_optional(pool)
            .await?,
    )
}

pub(crate) struct ProfileUpdate {
    text: ProfileText,
    replace_avatar: bool,
    avatar: Option<Avatar>,
}

impl ProfileUpdate {
    pub async fn parse(request: UpdateProfileRequest) -> Result<Self, InputError> {
        let text = ProfileText::parse(request.display_name, request.status, request.bio)?;
        let replace_avatar = request.avatar.is_some();
        let avatar = match request.avatar {
            Some(AvatarUpdate::Replace { png }) => Some(Avatar::decode(png).await?),
            _ => None,
        };
        Ok(Self {
            text,
            replace_avatar,
            avatar,
        })
    }

    pub async fn save(
        self,
        pool: &SqlitePool,
        token: &str,
    ) -> anyhow::Result<Option<AccountProfile>> {
        let mut transaction = pool.begin_with("BEGIN IMMEDIATE").await?;
        let Some(user) = auth::session_user(&mut *transaction, token).await? else {
            return Ok(None);
        };
        let row: ProfileRow = sqlx::query_as(&format!(
            "UPDATE users SET display_name = COALESCE(?, nickname), status = ?, bio = ?,
             avatar_id = CASE WHEN ? THEN ? ELSE avatar_id END,
             avatar_png = CASE WHEN ? THEN ? ELSE avatar_png END
             WHERE id = ? RETURNING {PROFILE_COLUMNS}"
        ))
        .bind(self.text.display_name)
        .bind(self.text.status)
        .bind(self.text.bio)
        .bind(self.replace_avatar)
        .bind(self.avatar.as_ref().map(|avatar| avatar.id.as_str()))
        .bind(self.replace_avatar)
        .bind(self.avatar.as_ref().map(|avatar| avatar.png.as_slice()))
        .bind(user.id.to_string())
        .fetch_one(&mut *transaction)
        .await?;
        let profile = row.into_profile()?;
        transaction.commit().await?;
        Ok(Some(profile))
    }
}
