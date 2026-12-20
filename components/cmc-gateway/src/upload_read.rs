//! Direct GET/HEAD responses for uploaded files and images.
//! Node authenticates the original request and returns the 204 permit; this
//! module validates the managed upload layout without following links, then
//! streams the selected byte range with the same headers as the Fastify routes.

use super::upload_files::{is_link_or_reparse, plain_metadata, root_metadata};
use super::{direct_error, Body};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::header::HeaderValue;
use hyper::{
    body::{Body as HyperBody, Frame},
    header, Response, StatusCode,
};
use serde_json::Value;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::Path;
use std::pin::Pin;
use std::task::{Context, Poll};
use tokio::io::{AsyncReadExt, AsyncSeekExt, SeekFrom};
use tokio::sync::mpsc;

pub(super) fn valid_image_id(id: &str) -> bool {
    [".png", ".jpg", ".gif", ".webp"]
        .into_iter()
        .find_map(|extension| id.strip_suffix(extension))
        .is_some_and(valid_uuid_chars)
}

pub(super) fn valid_file_id(id: &str) -> bool {
    valid_uuid_chars(id)
}

fn valid_uuid_chars(value: &str) -> bool {
    value.len() == 36
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) || byte == b'-')
}

enum UploadError {
    BadRequest(&'static str),
    Internal,
}

struct Resolved {
    file: File,
    size: u64,
    name: String,
    mime: String,
}

fn resolve_image(uploads: &Path, id: &str) -> Result<Resolved, UploadError> {
    const INVALID: UploadError = UploadError::BadRequest("无效的图片附件");
    if !valid_image_id(id) {
        return Err(INVALID);
    }
    if !matches!(root_metadata(uploads), Ok(Some(_))) {
        return Err(INVALID);
    }
    let path = uploads.join(id);
    let Some(metadata) = plain_metadata(&path) else {
        return Err(INVALID);
    };
    if !metadata.is_file() {
        return Err(INVALID);
    }
    let mime = image_mime(id).ok_or(INVALID)?;
    let file = open_plain_file(&path).map_err(|_| INVALID)?;
    Ok(Resolved {
        file,
        size: metadata.len(),
        name: id.to_string(),
        mime: mime.to_string(),
    })
}

fn resolve_file(uploads: &Path, id: &str) -> Result<Resolved, UploadError> {
    const INVALID: UploadError = UploadError::BadRequest("无效的文件附件");
    if !valid_file_id(id) {
        return Err(INVALID);
    }
    if !matches!(root_metadata(uploads), Ok(Some(_))) {
        return Err(INVALID);
    }
    let files = uploads.join("files");
    if !plain_metadata(&files).is_some_and(|metadata| metadata.is_dir()) {
        return Err(INVALID);
    }
    let folder = files.join(id);
    if !plain_metadata(&folder).is_some_and(|metadata| metadata.is_dir()) {
        return Err(INVALID);
    }
    let content = folder.join("content");
    let meta_path = folder.join("meta.json");
    let Some(content_metadata) = plain_metadata(&content) else {
        return Err(INVALID);
    };
    let Some(meta_metadata) = plain_metadata(&meta_path) else {
        return Err(INVALID);
    };
    if !content_metadata.is_file() || !meta_metadata.is_file() {
        return Err(INVALID);
    }
    let Some(data) = read_meta(&meta_path) else {
        return Err(INVALID);
    };
    if data.get("id").and_then(Value::as_str) != Some(id) {
        return Err(INVALID);
    }
    let size = content_metadata.len();
    if data.get("size").and_then(Value::as_f64) != Some(size as f64) {
        return Err(UploadError::BadRequest("文件附件不完整"));
    }
    let name = match data.get("name") {
        Some(Value::String(name)) => name.clone(),
        _ => id.to_string(),
    };
    let mime = match data.get("mime") {
        Some(Value::String(mime)) => mime.clone(),
        _ => "application/octet-stream".to_string(),
    };
    if HeaderValue::from_str(&mime).is_err() {
        return Err(INVALID);
    }
    let file = open_plain_file(&content).map_err(|_| INVALID)?;
    Ok(Resolved {
        file,
        size,
        name,
        mime,
    })
}

pub(super) fn open_plain_file(path: &Path) -> io::Result<File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if is_link_or_reparse(&metadata) || !metadata.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(file)
}

fn read_meta(path: &Path) -> Option<Value> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).ok()?;
    let metadata = file.metadata().ok()?;
    if is_link_or_reparse(&metadata) || !metadata.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(65537).read_to_end(&mut bytes).ok()?;
    if bytes.len() > 65536 {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

fn image_mime(id: &str) -> Option<&'static str> {
    if id.ends_with(".png") {
        Some("image/png")
    } else if id.ends_with(".jpg") {
        Some("image/jpeg")
    } else if id.ends_with(".gif") {
        Some("image/gif")
    } else if id.ends_with(".webp") {
        Some("image/webp")
    } else {
        None
    }
}

fn error_response(error: UploadError, head: bool) -> Response<Body> {
    match error {
        UploadError::BadRequest(message) => direct_error(StatusCode::BAD_REQUEST, message, head),
        UploadError::Internal => direct_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_server_error",
            head,
        ),
    }
}

pub(super) async fn direct_response(
    uploads: &Path,
    image: bool,
    id: &str,
    range: Option<&[u8]>,
    head: bool,
) -> Response<Body> {
    let uploads = uploads.to_path_buf();
    let id = id.to_string();
    let resolved = match tokio::task::spawn_blocking(move || {
        if image {
            resolve_image(&uploads, &id)
        } else {
            resolve_file(&uploads, &id)
        }
    })
    .await
    {
        Ok(Ok(resolved)) => resolved,
        Ok(Err(error)) => return error_response(error, head),
        Err(_) => return error_response(UploadError::Internal, head),
    };
    let Resolved {
        file,
        size,
        name,
        mime,
    } = resolved;

    let mut status = StatusCode::OK;
    let mut start = 0u64;
    let mut length = size;
    if !image {
        match parse_range(range, size) {
            ParsedRange::Full => {}
            ParsedRange::Partial {
                start: range_start,
                end,
            } => {
                status = StatusCode::PARTIAL_CONTENT;
                start = range_start;
                length = end - range_start + 1;
            }
            ParsedRange::Invalid => return range_not_satisfiable(size),
        }
    }

    let mut file = tokio::fs::File::from_std(file);
    if !head && length > 0 && start > 0 && file.seek(SeekFrom::Start(start)).await.is_err() {
        return error_response(
            UploadError::BadRequest(if image {
                "无效的图片附件"
            } else {
                "无效的文件附件"
            }),
            head,
        );
    }
    let body = file_body(file, length, head);
    let mut response = Response::new(body);
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&length.to_string()).expect("numeric content length"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    if image {
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_str(&mime).expect("valid image mime"),
        );
    } else {
        headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_str(&mime).expect("validated mime"),
        );
        let disposition = format!(
            "{}; filename*=UTF-8''{}",
            if is_inline(&mime) {
                "inline"
            } else {
                "attachment"
            },
            encode_uri_component(&name)
        );
        headers.insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_str(&disposition).expect("ascii content disposition"),
        );
        if status == StatusCode::PARTIAL_CONTENT {
            let end = start + length - 1;
            headers.insert(
                header::CONTENT_RANGE,
                HeaderValue::from_str(&format!("bytes {start}-{end}/{size}"))
                    .expect("numeric content range"),
            );
        }
    }
    response
}

fn is_inline(mime: &str) -> bool {
    if matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "application/pdf"
    ) {
        return true;
    }
    mime.strip_prefix("video/")
        .or_else(|| mime.strip_prefix("audio/"))
        .is_some_and(|rest| {
            !rest.is_empty()
                && rest.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric()
                        || matches!(byte, b'_' | b'.' | b'+' | b'-')
                })
        })
}

fn encode_uri_component(value: &str) -> String {
    use std::fmt::Write;
    let mut encoded = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(
                *byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if keep {
            encoded.push(*byte as char);
        } else {
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

enum ParsedRange {
    Full,
    Partial { start: u64, end: u64 },
    Invalid,
}

fn parse_range(header: Option<&[u8]>, size: u64) -> ParsedRange {
    let Some(bytes) = header else {
        return ParsedRange::Full;
    };
    if bytes.is_empty() {
        return ParsedRange::Full;
    }
    let Ok(value) = std::str::from_utf8(bytes) else {
        return ParsedRange::Invalid;
    };
    let Some(rest) = value.strip_prefix("bytes=") else {
        return ParsedRange::Invalid;
    };
    let Some((first, second)) = rest.split_once('-') else {
        return ParsedRange::Invalid;
    };
    if !first.bytes().all(|byte| byte.is_ascii_digit())
        || !second.bytes().all(|byte| byte.is_ascii_digit())
        || first.is_empty() && second.is_empty()
    {
        return ParsedRange::Invalid;
    }
    let size = i128::from(size);
    let (start, end) = if !first.is_empty() {
        let Some(start) = parse_safe_integer(first) else {
            return ParsedRange::Invalid;
        };
        let mut end = size - 1;
        if !second.is_empty() {
            if let Some(value) = parse_safe_integer(second) {
                if value < end {
                    end = value;
                }
            }
        }
        (start, end)
    } else {
        let start = match parse_safe_integer(second) {
            Some(value) => (size - value).max(0),
            None => 0,
        };
        (start, size - 1)
    };
    if start > end || start >= size || end < 0 {
        return ParsedRange::Invalid;
    }
    ParsedRange::Partial {
        start: start as u64,
        end: end as u64,
    }
}

fn parse_safe_integer(digits: &str) -> Option<i128> {
    if digits.is_empty() {
        return None;
    }
    let mut value = 0i128;
    for byte in digits.bytes() {
        value = value.checked_mul(10)?;
        value = value.checked_add(i128::from(byte - b'0'))?;
        if value > 9_007_199_254_740_991 {
            return None;
        }
    }
    Some(value)
}

pub(super) fn range_not_satisfiable(size: u64) -> Response<Body> {
    let body: Body = Full::new(Bytes::new())
        .map_err(|never| match never {})
        .boxed_unsync();
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_RANGE,
        HeaderValue::from_str(&format!("bytes */{size}")).expect("numeric content range"),
    );
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from_static("0"));
    response
}

pub(super) fn file_body(file: tokio::fs::File, length: u64, head: bool) -> Body {
    if head || length == 0 {
        Full::new(Bytes::new())
            .map_err(|never| match never {})
            .boxed_unsync()
    } else {
        let (sender, receiver) = mpsc::channel::<Result<Bytes, io::Error>>(8);
        tokio::spawn(stream_file(file, length, sender));
        ChannelBody { receiver }.boxed_unsync()
    }
}

struct ChannelBody {
    receiver: mpsc::Receiver<Result<Bytes, io::Error>>,
}

impl HyperBody for ChannelBody {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, io::Error>>> {
        let this = self.get_mut();
        match this.receiver.poll_recv(cx) {
            Poll::Ready(Some(Ok(data))) => Poll::Ready(Some(Ok(Frame::data(data)))),
            Poll::Ready(Some(Err(error))) => Poll::Ready(Some(Err(error))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

async fn stream_file(
    mut file: tokio::fs::File,
    mut remaining: u64,
    sender: mpsc::Sender<Result<Bytes, io::Error>>,
) {
    let mut buffer = vec![0u8; 64 * 1024];
    while remaining > 0 {
        let limit = remaining.min(buffer.len() as u64) as usize;
        match file.read(&mut buffer[..limit]).await {
            Ok(0) => return,
            Ok(count) => {
                remaining -= count as u64;
                if sender
                    .send(Ok(Bytes::copy_from_slice(&buffer[..count])))
                    .await
                    .is_err()
                {
                    return;
                }
            }
            Err(error) => {
                let _ = sender.send(Err(error)).await;
                return;
            }
        }
    }
}
