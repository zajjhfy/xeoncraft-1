use anyhow::{Context, Result, ensure};
use axum::http::HeaderValue;
use std::{
    env,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
};
use url::Url;

pub struct Config {
    pub db_path: PathBuf,
    pub seed_path: PathBuf,
    pub listen: SocketAddr,
    pub trusted_caddy_ip: IpAddr,
    pub allowed_origins: Vec<HeaderValue>,
    pub redeem_attempts: usize,
}

impl Config {
    pub fn from_env() -> Result<Self> {
        let allowed_origins = env::var("XEON_ALLOWED_ORIGINS")
            .unwrap_or_else(|_| "https://tauri.localhost,tauri://localhost".into())
            .split(',')
            .map(|value| allowed_origin(value.trim()))
            .collect::<Result<Vec<_>>>()?;
        let redeem_attempts = env::var("XEON_REDEEM_ATTEMPTS")
            .unwrap_or_else(|_| "10".into())
            .parse::<usize>()
            .context("invalid XEON_REDEEM_ATTEMPTS")?;
        ensure!(redeem_attempts > 0, "XEON_REDEEM_ATTEMPTS must be positive");
        Ok(Self {
            db_path: env::var_os("XEON_DB_PATH").map_or("xeoncraft.sqlite3".into(), PathBuf::from),
            seed_path: env::var_os("XEON_CHANNELS_SEED")
                .map_or("deploy/channels.toml".into(), PathBuf::from),
            listen: env::var("XEON_LISTEN")
                .unwrap_or_else(|_| "127.0.0.1:3000".into())
                .parse()
                .context("invalid XEON_LISTEN")?,
            trusted_caddy_ip: env::var("XEON_TRUSTED_CADDY_IP")
                .unwrap_or_else(|_| "127.0.0.1".into())
                .parse::<IpAddr>()
                .context("invalid XEON_TRUSTED_CADDY_IP")?
                .to_canonical(),
            allowed_origins,
            redeem_attempts,
        })
    }
}

fn allowed_origin(value: &str) -> Result<HeaderValue> {
    if matches!(value, "https://tauri.localhost" | "tauri://localhost") {
        return Ok(value.parse()?);
    }
    let url = Url::parse(value).context("invalid XEON_ALLOWED_ORIGINS entry")?;
    ensure!(
        matches!(url.scheme(), "http" | "https") && url.origin().ascii_serialization() == value,
        "XEON_ALLOWED_ORIGINS requires explicit origins"
    );
    Ok(value.parse()?)
}
