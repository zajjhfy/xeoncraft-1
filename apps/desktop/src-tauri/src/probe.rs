use protocol::{
    PROTOCOL_VERSION, ServerInfo,
    native::{NativeError, ProbeResult},
};
use reqwest::{Client, StatusCode, header, redirect::Policy};
use std::time::Duration;
use url::Url;

const MAX_PROBE_BYTES: usize = 4096;

pub fn canonical_origin(input: &str) -> Result<String, NativeError> {
    let address = input
        .strip_prefix("https://")
        .ok_or(NativeError::InvalidUrl)?;
    if input.len() > 2048
        || input
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
        || address.contains(['?', '#', '@', '\\', '%'])
        || address
            .split_once('/')
            .is_some_and(|(_, suffix)| !suffix.is_empty())
    {
        return Err(NativeError::InvalidUrl);
    }
    let url = Url::parse(input).map_err(|_| NativeError::InvalidUrl)?;
    if address.is_empty()
        || address.starts_with('/')
        || url.host().is_none()
        || url.port() == Some(0)
        || matches!(url.host_str(), Some("tauri.localhost" | "ipc.localhost"))
    {
        return Err(NativeError::InvalidUrl);
    }
    Ok(url.origin().ascii_serialization())
}

pub async fn server(origin: String) -> Result<ProbeResult, NativeError> {
    let client = Client::builder()
        .use_native_tls()
        .https_only(true)
        .redirect(Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|_| NativeError::Unreachable)?;
    let mut response = client
        .get(format!("{origin}/api/v1/server"))
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| NativeError::Unreachable)?;
    let json = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"));
    if response.status() != StatusCode::OK
        || !json
        || response
            .content_length()
            .is_some_and(|size| size > MAX_PROBE_BYTES as u64)
    {
        return Err(NativeError::InvalidResponse);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| NativeError::Unreachable)?
    {
        if chunk.len() > MAX_PROBE_BYTES - body.len() {
            return Err(NativeError::InvalidResponse);
        }
        body.extend_from_slice(&chunk);
    }
    let info: ServerInfo =
        serde_json::from_slice(&body).map_err(|_| NativeError::InvalidResponse)?;
    if info.server_id.is_nil() {
        return Err(NativeError::InvalidResponse);
    }
    if info.protocol_version != PROTOCOL_VERSION {
        return Err(NativeError::IncompatibleVersion);
    }
    Ok(ProbeResult { origin, info })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalizes_an_https_origin_without_accepting_other_url_parts() {
        assert_eq!(
            canonical_origin("https://Example.ts.net:443/").unwrap(),
            "https://example.ts.net"
        );
        assert_eq!(
            canonical_origin("https://[::1]:8443").unwrap(),
            "https://[::1]:8443"
        );
        for invalid in [
            "http://example.test",
            "https://example.test:0",
            "https:///example.test",
            "https://",
            "https://alice@example.test",
            "https://example.test/path/..",
            "https://example.test/%2e",
            "https://example.test/?",
            "https://example.test/#",
            "https://example.test\\foo",
            " https://example.test",
            "https://tauri.localhost",
            "https://example.test:0\n",
            "https://example.test//",
        ] {
            assert!(canonical_origin(invalid).is_err(), "{invalid}");
        }
    }
}
