use crate::{auth, messages::MessageError};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ImageDecoder, ImageFormat, ImageReader, Limits};
use protocol::messages::{
    MAX_MESSAGE_BODY_BYTES, MAX_MESSAGE_IMAGE_BYTES, MAX_MESSAGE_IMAGES, MAX_MESSAGE_IMAGES_BYTES,
};
use sha2::{Digest, Sha256};
use sqlx::{SqliteConnection, SqlitePool};
use std::io::Cursor;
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
    mime: &'static str,
    width: u32,
    height: u32,
    contents: Vec<u8>,
}

impl PendingImages {
    pub async fn decode(images: Vec<String>) -> Result<Self, MessageError> {
        if images.is_empty() {
            return Ok(Self::default());
        }
        if images.len() > MAX_MESSAGE_IMAGES {
            return Err(MessageError::InvalidRequest);
        }
        tokio::task::spawn_blocking(move || {
            let mut decoded = Vec::with_capacity(images.len());
            let mut total = 0;
            let mut hash = Sha256::new();
            for encoded in images {
                if encoded.len() > MAX_MESSAGE_IMAGE_BYTES.div_ceil(3) * 4 {
                    return Err(MessageError::InvalidRequest);
                }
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

    pub async fn save(
        self,
        connection: &mut SqliteConnection,
        message_id: Uuid,
    ) -> Result<(), sqlx::Error> {
        let message_id = message_id.to_string();
        for (position, image) in self.images.into_iter().enumerate() {
            sqlx::query(
                "INSERT INTO message_images (id, message_id, position, mime, width, height, contents)
                 VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&message_id)
            .bind(position as i64)
            .bind(image.mime)
            .bind(image.width)
            .bind(image.height)
            .bind(image.contents)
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
            mime,
            width,
            height,
            contents,
        })
    }
}

pub async fn read(
    pool: &SqlitePool,
    token: &str,
    id: Uuid,
) -> Result<(String, Vec<u8>), MessageError> {
    let mut transaction = pool.begin().await?;
    auth::session_user(&mut *transaction, token)
        .await?
        .ok_or(MessageError::InvalidSession)?;
    let image = sqlx::query_as("SELECT mime, contents FROM message_images WHERE id = ?")
        .bind(id.to_string())
        .fetch_optional(&mut *transaction)
        .await?
        .ok_or(MessageError::MessageNotFound)?;
    transaction.commit().await?;
    Ok(image)
}
