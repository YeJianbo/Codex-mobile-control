//! Direct streaming responses for non-rewritable `/preview/file/:id/*` assets.
//!
//! Fastify performs capability, expiry, project-boundary, extension and
//! hidden-segment checks before issuing this permit. Here we only open the
//! authorized real path without following reparse points, verify the opened
//! handle still resolves to that real path, enforce the 64 MiB cap and
//! RFC 7233 single-range semantics matching `previewProxy.ts`, and stream the
//! selected byte span via `upload_read::file_body`.

use super::{direct_json, upload_read, workspace_read, Body};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hyper::{header, Response, StatusCode};
use serde::Deserialize;
use std::{
    io::{ErrorKind, Seek, SeekFrom},
    path::PathBuf,
};

const MAX_PREVIEW_BYTES: u64 = 64 * 1024 * 1024;
const PREVIEW_CSP_SANDBOX: &str =
    "sandbox allow-scripts allow-forms allow-modals allow-downloads; frame-ancestors 'self'";

#[derive(Deserialize)]
struct Permit {
    kind: String,
    file: PathBuf,
    #[serde(rename = "contentType")]
    content_type: String,
    #[serde(rename = "maxBytes")]
    max_bytes: Option<u64>,
    #[serde(rename = "corsNull", default)]
    cors_null: bool,
    #[serde(default)]
    sandbox: bool,
    disposition: Option<String>,
}

enum PreviewRange {
    Full,
    Partial { start: u64, end: u64 },
    Invalid,
}

fn parse_u64_saturating(digits: &str) -> u64 {
    let mut value = 0u64;
    for byte in digits.bytes() {
        value = value
            .saturating_mul(10)
            .saturating_add(u64::from(byte - b'0'));
    }
    value
}

// Mirror `previewProxy.ts` single-range behavior: malformed or multi-range
// headers fall back to the full file (200), suffix ranges resolve from EOF,
// and an unsatisfiable range yields 416.
fn resolve_preview_range(raw: Option<&[u8]>, size: u64) -> PreviewRange {
    let Some(bytes) = raw else {
        return PreviewRange::Full;
    };
    let Ok(text) = std::str::from_utf8(bytes) else {
        return PreviewRange::Full;
    };
    let Some(spec) = text.trim().strip_prefix("bytes=") else {
        return PreviewRange::Full;
    };
    let Some((first, second)) = spec.split_once('-') else {
        return PreviewRange::Full;
    };
    if !first.bytes().all(|b| b.is_ascii_digit())
        || !second.bytes().all(|b| b.is_ascii_digit())
        || (first.is_empty() && second.is_empty())
    {
        return PreviewRange::Full;
    }
    let last_possible = size.saturating_sub(1);
    let (start, end) = if !first.is_empty() {
        let start = parse_u64_saturating(first).min(size);
        let end = if !second.is_empty() {
            parse_u64_saturating(second).min(last_possible)
        } else {
            last_possible
        };
        (start, end)
    } else {
        let suffix = parse_u64_saturating(second);
        (size.saturating_sub(suffix), last_possible)
    };
    if start > end || start >= size {
        return PreviewRange::Invalid;
    }
    if start != 0 || end != last_possible {
        PreviewRange::Partial { start, end }
    } else {
        PreviewRange::Full
    }
}

fn apply_common_headers(headers: &mut header::HeaderMap, permit: &Permit) {
    if permit.cors_null {
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
            header::HeaderValue::from_static("null"),
        );
        headers.insert(header::VARY, header::HeaderValue::from_static("Origin"));
    }
    headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    headers.insert(
        "x-content-type-options",
        header::HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        header::HeaderValue::from_static("no-referrer"),
    );
    if permit.sandbox {
        headers.insert(
            "content-security-policy",
            header::HeaderValue::from_static(PREVIEW_CSP_SANDBOX),
        );
    }
}

pub(crate) async fn respond(
    permit: header::HeaderValue,
    range: Option<Vec<u8>>,
    head: bool,
) -> Result<Response<Body>, ()> {
    let data = URL_SAFE_NO_PAD.decode(permit.as_bytes()).map_err(|_| ())?;
    let permit: Permit = serde_json::from_slice(&data).map_err(|_| ())?;
    if permit.kind != "preview_file" {
        return Err(());
    }
    let content_type = header::HeaderValue::from_str(&permit.content_type).map_err(|_| ())?;
    let disposition = match permit.disposition.as_deref() {
        Some(value) => Some(header::HeaderValue::from_str(value).map_err(|_| ())?),
        None => None,
    };
    let max_bytes = permit
        .max_bytes
        .unwrap_or(MAX_PREVIEW_BYTES)
        .min(MAX_PREVIEW_BYTES);

    tokio::task::spawn_blocking(move || {
        if !permit.file.is_absolute() {
            return Err(());
        }
        let mut file = match upload_read::open_plain_file(&permit.file) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let mut res = direct_json(
                    StatusCode::NOT_FOUND,
                    &serde_json::json!({ "error": "not_found" }),
                    head,
                );
                apply_common_headers(res.headers_mut(), &permit);
                return Ok(res);
            }
            Err(_) => return Err(()),
        };
        if !workspace_read::matches_handle(&file, &permit.file) {
            return Err(());
        }
        let size = file.metadata().map_err(|_| ())?.len();
        if size > max_bytes {
            let mut res = direct_json(
                StatusCode::PAYLOAD_TOO_LARGE,
                &serde_json::json!({
                    "error": "preview_file_too_large",
                    "maxBytes": max_bytes,
                }),
                head,
            );
            apply_common_headers(res.headers_mut(), &permit);
            return Ok(res);
        }

        let (status, start, length, content_range) =
            match resolve_preview_range(range.as_deref(), size) {
                PreviewRange::Invalid => {
                    let mut res = upload_read::range_not_satisfiable(size);
                    let headers = res.headers_mut();
                    headers.insert(header::CONTENT_TYPE, content_type);
                    apply_common_headers(headers, &permit);
                    if let Some(value) = disposition {
                        headers.insert(header::CONTENT_DISPOSITION, value);
                    }
                    return Ok(res);
                }
                PreviewRange::Full => (StatusCode::OK, 0, size, None),
                PreviewRange::Partial { start, end } => (
                    StatusCode::PARTIAL_CONTENT,
                    start,
                    end - start + 1,
                    Some(format!("bytes {start}-{end}/{size}")),
                ),
            };

        if !head && length > 0 && start > 0 {
            file.seek(SeekFrom::Start(start)).map_err(|_| ())?;
        }
        let body = upload_read::file_body(tokio::fs::File::from_std(file), length, head);
        let mut res = Response::new(body);
        *res.status_mut() = status;
        let headers = res.headers_mut();
        headers.insert(header::CONTENT_TYPE, content_type);
        apply_common_headers(headers, &permit);
        if let Some(value) = disposition {
            headers.insert(header::CONTENT_DISPOSITION, value);
        }
        if let Some(value) = content_range {
            headers.insert(
                header::CONTENT_RANGE,
                header::HeaderValue::from_str(&value).expect("numeric content range"),
            );
        }
        headers.insert(
            header::ACCEPT_RANGES,
            header::HeaderValue::from_static("bytes"),
        );
        headers.insert(header::CONTENT_LENGTH, length.into());
        Ok(res)
    })
    .await
    .map_err(|_| ())?
}
