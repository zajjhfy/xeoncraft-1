use crate::{acquire_image_decode_permit, auth, messages::MessageError};
use anyhow::Context;
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ImageDecoder, ImageFormat, ImageReader, Limits};
use protocol::messages::{
    MAX_MESSAGE_BODY_BYTES, MAX_MESSAGE_IMAGE_BYTES, MAX_MESSAGE_IMAGES, MAX_MESSAGE_IMAGES_BYTES,
};
use sha2::{Digest, Sha256};
use sqlx::{SqliteConnection, SqlitePool};
use std::{
    collections::HashSet,
    fs,
    io::{Cursor, ErrorKind, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
use uuid::Uuid;

pub const MAX_SEND_BODY_BYTES: usize =
    MAX_MESSAGE_BODY_BYTES * 6 + MAX_MESSAGE_IMAGES_BYTES.div_ceil(3) * 4 + 1024;
const MAX_IMAGE_SIDE: u32 = 8192;
const MAX_IMAGE_PIXELS: u64 = 24 * 1024 * 1024;

#[derive(Default)]
pub struct PendingImages {
    images: Vec<Image>,
    pub hash: Option<Vec<u8>>,
}

struct Image {
    id: Uuid,
    mime: &'static str,
    width: u32,
    height: u32,
    contents: Vec<u8>,
}

pub struct StagedImages {
    paths: Vec<PathBuf>,
    committed: bool,
}

impl StagedImages {
    pub fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for StagedImages {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        for path in &self.paths {
            let _ = fs::remove_file(path);
        }
    }
}

impl PendingImages {
    pub fn precheck(images: &[String]) -> Result<(), MessageError> {
        if images.len() > MAX_MESSAGE_IMAGES {
            return Err(MessageError::InvalidRequest);
        }
        let max_encoded = MAX_MESSAGE_IMAGE_BYTES.div_ceil(3) * 4;
        for encoded in images {
            if encoded.len() > max_encoded {
                return Err(MessageError::InvalidRequest);
            }
        }
        Ok(())
    }

    pub async fn decode(images: Vec<String>) -> Result<Self, MessageError> {
        if images.is_empty() {
            return Ok(Self::default());
        }
        Self::precheck(&images)?;
        let permit = acquire_image_decode_permit().await;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let mut decoded = Vec::with_capacity(images.len());
            let mut total = 0;
            let mut hash = Sha256::new();
            for encoded in images {
                let contents = STANDARD
                    .decode(encoded)
                    .map_err(|_| MessageError::InvalidRequest)?;
                total += contents.len();
                if contents.len() > MAX_MESSAGE_IMAGE_BYTES || total > MAX_MESSAGE_IMAGES_BYTES {
                    return Err(MessageError::InvalidRequest);
                }
                hash.update(Sha256::digest(&contents));
                decoded.push(Image::validate(contents).ok_or(MessageError::InvalidRequest)?);
            }
            Ok(Self {
                images: decoded,
                hash: Some(hash.finalize().to_vec()),
            })
        })
        .await
        .map_err(anyhow::Error::from)?
    }

    pub async fn stage(&self, media_dir: &Path) -> Result<StagedImages, MessageError> {
        if self.images.is_empty() {
            return Ok(StagedImages {
                paths: Vec::new(),
                committed: true,
            });
        }
        let media_dir = media_dir.to_path_buf();
        let files: Vec<(Uuid, Vec<u8>)> = self
            .images
            .iter()
            .map(|image| (image.id, image.contents.clone()))
            .collect();
        tokio::task::spawn_blocking(move || -> anyhow::Result<StagedImages> {
            fs::create_dir_all(&media_dir)
                .with_context(|| format!("create media directory at {}", media_dir.display()))?;
            let mut staged = StagedImages {
                paths: Vec::with_capacity(files.len()),
                committed: false,
            };
            for (id, bytes) in files {
                let target = media_dir.join(id.to_string());
                write_atomic(&media_dir, &target, &bytes)?;
                staged.paths.push(target);
            }
            Ok(staged)
        })
        .await
        .map_err(anyhow::Error::from)?
        .map_err(MessageError::Internal)
    }

    pub async fn save(
        self,
        connection: &mut SqliteConnection,
        message_id: Uuid,
    ) -> Result<(), sqlx::Error> {
        let message_id = message_id.to_string();
        for (position, image) in self.images.into_iter().enumerate() {
            sqlx::query(
                "INSERT INTO message_images (id, message_id, position, mime, width, height, contents)
                 VALUES (?, ?, ?, ?, ?, ?, NULL)",
            )
            .bind(image.id.to_string())
            .bind(&message_id)
            .bind(position as i64)
            .bind(image.mime)
            .bind(image.width)
            .bind(image.height)
            .execute(&mut *connection)
            .await?;
        }
        Ok(())
    }
}

impl Image {
    fn validate(contents: Vec<u8>) -> Option<Self> {
        let format = image::guess_format(&contents).ok()?;
        let mime = match format {
            ImageFormat::Png => "image/png",
            ImageFormat::Jpeg => "image/jpeg",
            ImageFormat::Gif => "image/gif",
            ImageFormat::WebP => "image/webp",
            _ => return None,
        };
        let mut reader = ImageReader::with_format(Cursor::new(&contents), format);
        let mut limits = Limits::default();
        limits.max_image_width = Some(MAX_IMAGE_SIDE);
        limits.max_image_height = Some(MAX_IMAGE_SIDE);
        limits.max_alloc = Some(128 * 1024 * 1024);
        reader.limits(limits);
        let decoder = reader.into_decoder().ok()?;
        let (width, height) = decoder.dimensions();
        if width == 0
            || height == 0
            || u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS
            || decoder.total_bytes() > 128 * 1024 * 1024
        {
            return None;
        }
        // Check that the first frame decodes while retaining the original bytes and animation.
        image::DynamicImage::from_decoder(decoder).ok()?;
        Some(Self {
            id: Uuid::new_v4(),
            mime,
            width,
            height,
            contents,
        })
    }
}

fn write_atomic(directory: &Path, destination: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    let mut temp =
        NamedTempFile::new_in(directory).context("create temporary message image file")?;
    temp.write_all(bytes).context("write message image bytes")?;
    temp.as_file()
        .sync_all()
        .context("flush message image file")?;
    match temp.persist_noclobber(destination) {
        Ok(_) => Ok(()),
        Err(error) if error.error.kind() == ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error.error)
            .with_context(|| format!("publish message image file to {}", destination.display())),
    }
}

pub async fn migrate_legacy_blobs(pool: &SqlitePool, media_dir: &Path) -> anyhow::Result<usize> {
    let mut migrated = 0;
    loop {
        let batch: Vec<(String, Vec<u8>)> = sqlx::query_as(
            "SELECT id, contents FROM message_images WHERE contents IS NOT NULL LIMIT 16",
        )
        .fetch_all(pool)
        .await?;
        if batch.is_empty() {
            return Ok(migrated);
        }
        let dir = media_dir.to_path_buf();
        let ids: Vec<String> =
            tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<String>> {
                fs::create_dir_all(&dir)
                    .with_context(|| format!("create media directory at {}", dir.display()))?;
                let mut written = Vec::with_capacity(batch.len());
                for (id, bytes) in batch {
                    let parsed = Uuid::parse_str(&id)
                        .with_context(|| format!("invalid message_images.id '{id}'"))?;
                    let target = dir.join(parsed.to_string());
                    if !target.exists() {
                        write_atomic(&dir, &target, &bytes)?;
                    }
                    written.push(id);
                }
                Ok(written)
            })
            .await??;
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        for id in &ids {
            sqlx::query("UPDATE message_images SET contents = NULL WHERE id = ?")
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        migrated += ids.len();
    }
}

pub async fn prune_orphans(pool: &SqlitePool, media_dir: &Path) -> anyhow::Result<usize> {
    if !media_dir.exists() {
        return Ok(0);
    }
    let active: HashSet<String> = sqlx::query_scalar("SELECT id FROM message_images")
        .fetch_all(pool)
        .await?
        .into_iter()
        .collect();
    let dir = media_dir.to_path_buf();
    tokio::task::spawn_blocking(move || -> anyhow::Result<usize> {
        let mut removed = 0;
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(0),
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("read media directory {}", dir.display()));
            }
        };
        for entry in entries {
            let entry = entry?;
            let path = entry.path();
            if !entry.file_type()?.is_file() {
                continue;
            }
            let keep = entry
                .file_name()
                .to_str()
                .is_some_and(|name| active.contains(name));
            if !keep {
                match fs::remove_file(&path) {
                    Ok(()) => removed += 1,
                    Err(error) if error.kind() == ErrorKind::NotFound => {}
                    Err(error) => {
                        tracing::warn!(path = %path.display(), %error, "could not remove orphaned media file");
                    }
                }
            }
        }
        Ok(removed)
    })
    .await?
}

pub async fn remove_files(media_dir: &Path, ids: &[String]) {
    if ids.is_empty() {
        return;
    }
    for id in ids {
        let Ok(parsed) = Uuid::parse_str(id) else {
            continue;
        };
        let path = media_dir.join(parsed.to_string());
        match tokio::fs::remove_file(&path).await {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "could not remove deleted message image file");
            }
        }
    }
}

pub async fn read(
    pool: &SqlitePool,
    media_dir: &Path,
    token: &str,
    id: Uuid,
) -> Result<(String, Vec<u8>), MessageError> {
    auth::session_user(pool, token)
        .await?
        .ok_or(MessageError::InvalidSession)?;
    let (mime, contents): (String, Option<Vec<u8>>) =
        sqlx::query_as("SELECT mime, contents FROM message_images WHERE id = ?")
            .bind(id.to_string())
            .fetch_optional(pool)
            .await?
            .ok_or(MessageError::MessageNotFound)?;
    let bytes = match contents {
        Some(bytes) => bytes,
        None => {
            let path = media_dir.join(id.to_string());
            tokio::fs::read(&path)
                .await
                .with_context(|| format!("read message image file {}", path.display()))?
        }
    };
    Ok((mime, bytes))
}
