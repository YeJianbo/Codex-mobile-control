//! Only the private worker selects a configured root or an approved external
//! file. Resolve project targets within that root before opening them.
use super::{direct_error, direct_json, direct_response_bytes, upload_read, workspace_diff, Body};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hyper::{header, Response, StatusCode};
use serde::Deserialize;
use std::{
    fs::File,
    io::{Read, Seek},
    path::{Path, PathBuf},
};

#[derive(Deserialize)]
struct Permit {
    file: PathBuf,
    #[serde(rename = "projectRoot")]
    project_root: Option<PathBuf>,
    #[serde(rename = "type")]
    mime: Option<String>,
    limit: Option<u64>,
    sandbox: bool,
    cache: Option<Cache>,
    #[serde(default)]
    image: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Cache {
    Output,
    History,
}

fn check_image(file: &mut File, mime: &str, size: u64) -> Result<(), ()> {
    let mut prefix = [0u8; 16];
    file.read_exact(&mut prefix[..size.min(16) as usize])
        .map_err(|_| ())?;
    let valid = match mime {
        "image/png" => prefix.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => prefix.starts_with(b"\xff\xd8\xff"),
        "image/gif" => prefix.starts_with(b"GIF87a") || prefix.starts_with(b"GIF89a"),
        "image/webp" => prefix.starts_with(b"RIFF") && &prefix[8..12] == b"WEBP",
        _ => false,
    };
    if !valid {
        return Err(());
    }
    file.rewind().map_err(|_| ())
}

#[cfg(windows)]
fn strip_verbatim(path: PathBuf) -> PathBuf {
    if let Some(value) = path.to_str() {
        if let Some(unc) = value.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(plain) = value.strip_prefix(r"\\?\") {
            return PathBuf::from(plain);
        }
    }
    path
}

#[cfg(not(windows))]
fn strip_verbatim(path: PathBuf) -> PathBuf {
    path
}

fn is_clean_absolute(path: &Path) -> bool {
    path.is_absolute()
        && !path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
}

fn parse_git_rel_path(raw: &str) -> Result<PathBuf, ()> {
    if raw.is_empty() || raw.contains('\0') || raw.contains('\\') || Path::new(raw).is_absolute() {
        return Err(());
    }
    let mut out = PathBuf::new();
    for segment in raw.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(());
        }
        let mut parts = Path::new(segment).components();
        match (parts.next(), parts.next()) {
            (Some(std::path::Component::Normal(name)), None) => out.push(name),
            _ => return Err(()),
        }
    }
    if out.as_os_str().is_empty() {
        return Err(());
    }
    Ok(out)
}

/// Independently canonicalize `project_root` (must be an existing directory)
/// and `target`, returning `(real_project_root, real_target)` only when
/// `real_target` resides within `real_project_root` by path components.
fn canonical_within_root(project_root: &Path, target: &Path) -> Result<(PathBuf, PathBuf), ()> {
    if !is_clean_absolute(project_root) || !is_clean_absolute(target) {
        return Err(());
    }
    if !target.starts_with(project_root) {
        return Err(());
    }
    let real_root = strip_verbatim(std::fs::canonicalize(project_root).map_err(|_| ())?);
    if !real_root.is_dir() {
        return Err(());
    }
    let real_target = strip_verbatim(std::fs::canonicalize(target).map_err(|_| ())?);
    if !real_target.starts_with(&real_root) {
        return Err(());
    }
    Ok((real_root, real_target))
}

// Check the opened handle as well: a parent junction may have changed
// between the worker's realpath check and opening this file.
#[cfg(windows)]
pub(super) fn matches_handle(file: &File, path: &Path) -> bool {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;
    let mut buf = vec![0u16; path.as_os_str().len() + 16];
    // SAFETY: file stays open and buf has room for the supplied UTF-16 count.
    let len = unsafe {
        GetFinalPathNameByHandleW(file.as_raw_handle(), buf.as_mut_ptr(), buf.len() as u32, 0)
    } as usize;
    if len == 0 || len >= buf.len() {
        return false;
    }
    let actual = std::ffi::OsString::from_wide(&buf[..len]);
    if actual.to_str().is_none() {
        return false;
    }
    strip_verbatim(PathBuf::from(actual)) == path
}

#[cfg(not(windows))]
pub(super) fn matches_handle(file: &File, path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let (Ok(opened), Ok(current)) = (file.metadata(), std::fs::symlink_metadata(path)) else {
        return false;
    };
    current.is_file()
        && opened.dev() == current.dev()
        && opened.ino() == current.ino()
        && path.canonicalize().is_ok_and(|p| p == path)
}

// Directory counterpart of matches_handle for the direct directory
// permit: the opened directory must still resolve to the authorized
// real path (a link repointed after issuance is rejected). On Windows
// the handle's final path comparison already handles verbatim paths.
#[cfg(windows)]
fn matches_dir_handle(file: &File, path: &Path) -> bool {
    matches_handle(file, path)
}

#[cfg(not(windows))]
fn matches_dir_handle(file: &File, path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let (Ok(opened), Ok(current)) = (file.metadata(), std::fs::symlink_metadata(path)) else {
        return false;
    };
    current.is_dir()
        && opened.dev() == current.dev()
        && opened.ino() == current.ino()
        && path.canonicalize().is_ok_and(|p| p == path)
}

/// Open a directory for handle verification. Plain File::open is
/// refused for directories on Windows; FILE_FLAG_BACKUP_SEMANTICS
/// (0x0200_0000) is required there.
fn open_directory(path: &Path) -> Result<File, ()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
            .map_err(|_| ())
    }
    #[cfg(not(windows))]
    {
        File::open(path).map_err(|_| ())
    }
}

pub(super) async fn respond_diff(
    header: header::HeaderValue,
    head: bool,
) -> Result<Response<Body>, ()> {
    let data = URL_SAFE_NO_PAD.decode(header.as_bytes()).map_err(|_| ())?;
    let input: serde_json::Value = serde_json::from_slice(&data).map_err(|_| ())?;
    if !matches!(input["kind"].as_str(), Some("project" | "file" | "hunks" | "list")) {
        return Err(());
    }
    // A cancelled HTTP request must not release the slot while Git is still running.
    static DIFF_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let Ok(Ok(slot)) =
        tokio::time::timeout(std::time::Duration::from_secs(8), DIFF_SLOTS.acquire()).await
    else {
        return Ok(direct_error(StatusCode::BAD_REQUEST, "Git 操作超时", head));
    };
    let result = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        // Sorting and path authorization must be settled before Git starts:
        // any failure here declines to the replay path while no Git process
        // has run yet. After workspace_diff::run, failures are answered
        // directly and never replayed (that would start Git again).
        let kind = input["kind"].as_str().ok_or(())?;
        let collator = if kind == "list" {
            let locale = input["locale"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or(())?;
            Some(crate::workspace_collation::Collator::open(locale).map_err(|_| ())?)
        } else {
            None
        };
        let root_str = input["root"].as_str().filter(|s| !s.is_empty()).ok_or(())?;
        let root_path = Path::new(root_str);
        if !is_clean_absolute(root_path) {
            return Err(());
        }
        let real_root = strip_verbatim(std::fs::canonicalize(root_path).map_err(|_| ())?);
        if !real_root.is_dir() {
            return Err(());
        }
        let _opened_root = open_directory(&real_root).map_err(|_| ())?;
        if !matches_dir_handle(&_opened_root, &real_root) {
            return Err(());
        }
        let _opened_target = if matches!(kind, "file" | "hunks") {
            let git_path = input["path"].as_str().filter(|s| !s.is_empty()).ok_or(())?;
            let abs_str = input["absolutePath"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or(())?;
            let rel_path = parse_git_rel_path(git_path)?;
            let abs_path = Path::new(abs_str);
            if !is_clean_absolute(abs_path) {
                return Err(());
            }
            let expected_abs = root_path.join(&rel_path);
            if !abs_path.components().eq(expected_abs.components()) {
                return Err(());
            }
            let (checked_root, real_target) = canonical_within_root(root_path, abs_path)?;
            if checked_root != real_root || !real_target.starts_with(&real_root) {
                return Err(());
            }
            if !real_target.is_file() {
                return Err(());
            }
            let file = upload_read::open_plain_file(&real_target).map_err(|_| ())?;
            if !matches_handle(&file, &real_target) {
                return Err(());
            }
            Some(file)
        } else {
            None
        };
        // Run Git from the verified directory, even when the configured root
        // is itself a junction whose target can change.
        let mut input = input;
        input["root"] = real_root.to_str().ok_or(())?.into();
        let mut value = match workspace_diff::run(&input) {
            Ok(value) => value,
            Err(_) => {
                return Ok(direct_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_server_error",
                    head,
                ));
            }
        };
        let message = match value["error"].as_str() {
            None => {
                if let Some(collator) = &collator {
                    let sorted = value
                        .get_mut("files")
                        .and_then(|files| files.as_array_mut())
                        .map(|files| {
                            files.sort_by(|a, b| {
                                collator.compare(
                                    a["path"].as_str().unwrap_or(""),
                                    b["path"].as_str().unwrap_or(""),
                                )
                            })
                        });
                    if sorted.is_none() {
                        return Ok(direct_error(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "internal_server_error",
                            head,
                        ));
                    }
                }
                return Ok(direct_json(StatusCode::OK, &value, head));
            }
            Some("not_git_repository") => "当前项目不是 Git 仓库",
            Some("git_timeout") => "Git 操作超时",
            Some("output_too_large") => {
                if input["kind"].as_str() == Some("list") {
                    "Git 文件列表超过 5 MiB"
                } else {
                    "Git 差异内容过大"
                }
            }
            Some("git_failed") => value["message"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("Git 操作失败"),
            _ => "Git 操作失败",
        };
        Ok(direct_error(StatusCode::BAD_REQUEST, message, head))
    })
    .await;
    result.unwrap_or_else(|_| {
        Ok(direct_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_server_error",
            head,
        ))
    })
}

pub(super) async fn respond_directory(
    header: header::HeaderValue,
    head: bool,
) -> Result<Response<Body>, ()> {
    let data = URL_SAFE_NO_PAD.decode(header.as_bytes()).map_err(|_| ())?;
    let input: serde_json::Value = serde_json::from_slice(&data).map_err(|_| ())?;
    if input["kind"].as_str() != Some("directory") {
        return Err(());
    }
    let root_path = PathBuf::from(input["root"].as_str().ok_or(())?);
    let project_root_path = PathBuf::from(input["projectRoot"].as_str().ok_or(())?);
    let locale = input["locale"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(())?
        .to_string();
    tokio::task::spawn_blocking(move || {
        // The collator is created and used only on this blocking thread;
        // unavailable -> decline before any scan runs.
        let collator = crate::workspace_collation::Collator::open(&locale).map_err(|_| ())?;
        let (_real_project_root, real_target) =
            canonical_within_root(&project_root_path, &root_path)?;
        // Portable project-relative prefix of the listed directory, from
        // the authorized logical permit paths. The scan runs against the
        // canonicalized real target; each row path is restored below.
        let prefix = root_path
            .strip_prefix(&project_root_path)
            .map_err(|_| ())?
            .components()
            .map(|c| c.as_os_str().to_str().ok_or(()).map(str::to_string))
            .collect::<Result<Vec<_>, ()>>()?
            .join("/");
        // Hold the handle through the scan; a link repointed between
        // canonicalize and open fails the final handle check.
        let opened = open_directory(&real_target).map_err(|_| ())?;
        if !matches_dir_handle(&opened, &real_target) {
            return Err(());
        }
        let real_target_str = real_target.to_str().ok_or(())?;
        let run_input =
            serde_json::json!({ "root": real_target_str, "projectRoot": real_target_str });
        let mut value = crate::workspace_directory::run(&run_input).map_err(|_| ())?;
        if value.get("error").and_then(|e| e.as_str()) == Some("not_directory") {
            return Ok(direct_error(StatusCode::BAD_REQUEST, "路径不是目录", head));
        }
        let rows = value.as_array_mut().ok_or(())?;
        // Mutate rows in place: drop modifiedMs and restore the full
        // project-relative path under the authorized prefix.
        for row in rows.iter_mut() {
            let object = row.as_object_mut().ok_or(())?;
            object.remove("modifiedMs");
            if !prefix.is_empty() {
                let inner = object.get("path").and_then(|v| v.as_str()).ok_or(())?;
                object.insert("path".into(), serde_json::Value::String(format!("{prefix}/{inner}")));
            }
        }
        rows.sort_by(|a, b| {
            let (ka, kb) = (
                a["kind"].as_str().unwrap_or(""),
                b["kind"].as_str().unwrap_or(""),
            );
            if ka != kb {
                return if ka == "directory" {
                    std::cmp::Ordering::Less
                } else {
                    std::cmp::Ordering::Greater
                };
            }
            collator.compare(a["name"].as_str().unwrap_or(""), b["name"].as_str().unwrap_or(""))
        });
        let mut response = serde_json::Map::new();
        response.insert("files".into(), value);
        Ok(direct_json(StatusCode::OK, &serde_json::Value::Object(response), head))
    })
    .await
    .map_err(|_| ())?
}

pub(super) async fn respond(
    header: header::HeaderValue,
    raw: bool,
    head: bool,
) -> Result<Response<Body>, ()> {
    let data = URL_SAFE_NO_PAD.decode(header.as_bytes()).map_err(|_| ())?;
    let permit: Permit = serde_json::from_slice(&data).map_err(|_| ())?;
    tokio::task::spawn_blocking(move || {
        let target = if let Some(project_root) = permit.project_root.as_deref() {
            let (_real_root, real_file) = canonical_within_root(project_root, &permit.file)?;
            real_file
        } else {
            if !permit.file.is_absolute() {
                return Err(());
            }
            permit.file.clone()
        };
        if !target.is_file() {
            return Err(());
        }
        let mut file = upload_read::open_plain_file(&target).map_err(|_| ())?;
        if !matches_handle(&file, &target) {
            return Err(());
        }
        let size = file.metadata().map_err(|_| ())?.len();
        if raw {
            if permit.cache.is_some() && size > permit.limit.ok_or(())? {
                return Err(());
            }
            let mime = permit.mime.ok_or(())?;
            if permit.image {
                check_image(&mut file, &mime, size)?;
            }
            let mime = header::HeaderValue::from_str(&mime).map_err(|_| ())?;
            let body = upload_read::file_body(tokio::fs::File::from_std(file), size, head);
            let mut res = Response::new(body);
            let headers = res.headers_mut();
            headers.insert(header::CONTENT_TYPE, mime);
            headers.insert(header::CONTENT_LENGTH, size.into());
            if let Some(cache) = permit.cache {
                let value = match cache {
                    Cache::Output => "private, no-store",
                    Cache::History => "private, max-age=300",
                };
                headers.insert(
                    header::CACHE_CONTROL,
                    header::HeaderValue::from_static(value),
                );
            }
            headers.insert(
                "x-content-type-options",
                header::HeaderValue::from_static("nosniff"),
            );
            if permit.sandbox {
                headers.insert(
                    "content-security-policy",
                    header::HeaderValue::from_static("sandbox"),
                );
            }
            return Ok(res);
        }
        let limit = permit.limit.ok_or(())?;
        if size > limit {
            return Err(());
        }
        let mut bytes = Vec::with_capacity(size as usize);
        file.take(limit + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| ())?;
        if bytes.len() as u64 > limit || bytes.contains(&0) {
            return Err(());
        }
        let payload = serde_json::json!({
            "content": String::from_utf8_lossy(&bytes),
            "encoding": "utf8",
            "size": size,
        });
        Ok(direct_response_bytes(
            StatusCode::OK,
            serde_json::to_vec(&payload).map_err(|_| ())?.into(),
            head,
        ))
    })
    .await
    .map_err(|_| ())?
}
