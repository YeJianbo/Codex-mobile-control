use super::{fixed, Body};
use bytes::Bytes;
use hyper::{Response, StatusCode};
use serde::{Deserialize, Serialize};
use std::{io, path::Path};
use tokio::{fs::File, io::AsyncReadExt};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Release {
    package_name: String,
    version_name: String,
    version_code: u64,
    size: u64,
    sha256: String,
    #[serde(default)]
    notes: String,
    published_at: String,
}

async fn manifest(dir: &Path) -> io::Result<Bytes> {
    let mut raw = Vec::new();
    File::open(dir.join("android.json"))
        .await?
        .take(256 * 1024 + 1)
        .read_to_end(&mut raw)
        .await?;
    if raw.len() > 256 * 1024 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let release: Release = serde_json::from_slice(&raw)?;
    let apk = tokio::fs::metadata(dir.join("android.apk")).await?;
    if release.package_name != "com.localcodex.control"
        || release.version_name.is_empty()
        || release.version_code == 0
        || !(1..=100 * 1024 * 1024).contains(&release.size)
        || !apk.is_file()
        || apk.len() != release.size
        || release.notes.encode_utf16().count() > 20000
        || release.sha256.len() != 64
        || !release
            .sha256
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    // Only the public manifest fields go on the wire.
    Ok(serde_json::to_vec(&release)?.into())
}

pub(super) async fn serve(dir: &Path) -> Response<Body> {
    match manifest(dir).await {
        Ok(bytes) => fixed(StatusCode::OK, bytes),
        Err(_) => fixed(
            StatusCode::SERVICE_UNAVAILABLE,
            Bytes::from_static(r#"{"error":"Android 更新正在发布，请稍后重试"}"#.as_bytes()),
        ),
    }
}
