use super::{android_release, fixed, Body};
use bytes::Bytes;
use http_body_util::{BodyExt, Empty};
use hyper::{
    body::{Body as HttpBody, Frame, SizeHint},
    header, HeaderMap, Response, StatusCode,
};
use std::{
    io,
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::UNIX_EPOCH,
};
use tokio::{
    fs::File,
    io::{AsyncRead, ReadBuf},
    sync::{OwnedSemaphorePermit, Semaphore},
};

// This is a public allowlist, never a mount of dist, public or node_modules.
fn console_asset(name: &str) -> Option<(&'static str, &'static str)> {
    Some(match name {
        "file-links.js" => ("public/file-links.js", "text/javascript"),
        "file-citation.js" => ("dist/services/fileCitation.js", "text/javascript"),
        "compat.js" => ("node_modules/core-js-bundle/minified.js", "text/javascript"),
        "math.js" => ("public/math.js", "text/javascript"),
        "katex.js" => ("node_modules/katex/dist/katex.mjs", "text/javascript"),
        "katex.css" => ("node_modules/katex/dist/katex.min.css", "text/css"),
        "pdf.js" => (
            "node_modules/pdfjs-dist/legacy/build/pdf.mjs",
            "text/javascript",
        ),
        "pdf.worker.js" => (
            "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
            "text/javascript",
        ),
        "custom-controls.js" => ("public/custom-controls.js", "text/javascript"),
        "preview-runtime.js" => ("public/preview-runtime.js", "text/javascript"),
        "console.css" => ("public/console.css", "text/css"),
        "console-dsh-process.css" => ("public/console-dsh-process.css", "text/css"),
        "harness-hermes.svg" => ("public/harness-hermes.svg", "image/svg+xml"),
        "harness-opencode.svg" => ("public/harness-opencode.svg", "image/svg+xml"),
        "harness-deepseek.svg" => ("public/harness-deepseek.svg", "image/svg+xml"),
        "harness-commandcode.svg" => ("public/harness-commandcode.svg", "image/svg+xml"),
        "console.js" => ("public/console.js", "text/javascript"),
        "channels-ui.js" => ("public/channels-ui.js", "text/javascript"),
        "console-core.js" => ("public/console-core.js", "text/javascript"),
        "console-dsh-model.js" => ("public/console-dsh-model.js", "text/javascript"),
        "console-process.js" => ("public/console-process.js", "text/javascript"),
        "console-thread-tools.js" => ("public/console-thread-tools.js", "text/javascript"),
        "console-thread-panels.js" => ("public/console-thread-panels.js", "text/javascript"),
        "console-workflows.js" => ("public/console-workflows.js", "text/javascript"),
        "automation-schedule.js" => ("public/automation-schedule.js", "text/javascript"),
        "model-identity.js" => ("public/model-identity.js", "text/javascript"),
        "model-controls.js" => ("public/model-controls.js", "text/javascript"),
        "settings-controller.js" => ("public/settings-controller.js", "text/javascript"),
        "pi-provider-manager.js" => ("public/pi-provider-manager.js", "text/javascript"),
        "management-controller.js" => ("public/management-controller.js", "text/javascript"),
        "model-config-state.js" => ("public/model-config/state.js", "text/javascript"),
        "model-config-adapters.js" => ("public/model-config/adapters.js", "text/javascript"),
        "model-config-validate.js" => ("public/model-config/validate.js", "text/javascript"),
        "model-config-render.js" => ("public/model-config/render.js", "text/javascript"),
        "model-config.css" => ("public/model-config.css", "text/css"),
        "attachments-controller.js" => ("public/attachments-controller.js", "text/javascript"),
        "compaction-events.js" => ("public/compaction-events.js", "text/javascript"),
        "thread-family.js" => ("public/thread-family.js", "text/javascript"),
        "thread-cache.js" => ("public/thread-cache.js", "text/javascript"),
        "patch-view.js" => ("public/patch-view.js", "text/javascript"),
        "highlight.js" => ("public/highlight.js", "text/javascript"),
        "xterm.js" => ("node_modules/@xterm/xterm/lib/xterm.js", "text/javascript"),
        "xterm.css" => ("node_modules/@xterm/xterm/css/xterm.css", "text/css"),
        "xterm-fit.js" => (
            "node_modules/@xterm/addon-fit/lib/addon-fit.js",
            "text/javascript",
        ),
        "marked.js" => ("node_modules/marked/lib/marked.esm.js", "text/javascript"),
        "purify.js" => (
            "node_modules/dompurify/dist/purify.es.mjs",
            "text/javascript",
        ),
        _ => return None,
    })
}

fn console_font(name: &str) -> Option<&'static str> {
    let (stem, extension) = name.strip_prefix("KaTeX_")?.rsplit_once('.')?;
    if stem.is_empty()
        || !stem
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    {
        return None;
    }
    match extension {
        "woff2" => Some("font/woff2"),
        "woff" => Some("font/woff"),
        "ttf" => Some("font/ttf"),
        _ => None,
    }
}

fn missing() -> Response<Body> {
    fixed(
        StatusCode::NOT_FOUND,
        Bytes::from_static(br#"{"error":"not_found"}"#),
    )
}

fn empty() -> Body {
    Empty::<Bytes>::new()
        .map_err(|never| match never {})
        .boxed_unsync()
}

pub(super) async fn serve(
    root: &Path,
    downloads: &Path,
    slots: &Arc<Semaphore>,
    path: &str,
    headers: &HeaderMap,
    head: bool,
) -> Option<Response<Body>> {
    let (target, mime, attachment) = match path {
        "/" => {
            return Some(
                Response::builder()
                    .status(StatusCode::FOUND)
                    .header(header::LOCATION, "/console")
                    .body(empty())
                    .unwrap(),
            )
        }
        "/console" | "/console/" => (
            root.join("public/console.html"),
            "text/html; charset=utf-8",
            false,
        ),
        "/downloads/android.json" => (downloads.join("android.json"), "application/json", false),
        "/downloads/android.apk" => (
            downloads.join("android.apk"),
            "application/vnd.android.package-archive",
            true,
        ),
        _ => {
            let name = path.strip_prefix("/console/assets/")?;
            if let Some(font) = name.strip_prefix("fonts/") {
                let Some(mime) = console_font(font) else {
                    return Some(missing());
                };
                (
                    root.join("node_modules/katex/dist/fonts").join(font),
                    mime,
                    false,
                )
            } else {
                let Some((file, mime)) = console_asset(name) else {
                    return Some(missing());
                };
                (root.join(file), mime, false)
            }
        }
    };
    // Slow downloads retain their own permit until the body is dropped. They
    // never occupy the pool used to forward authenticated API requests.
    let Ok(permit) = slots.clone().try_acquire_owned() else {
        return Some(fixed(
            StatusCode::SERVICE_UNAVAILABLE,
            Bytes::from_static(br#"{"error":"gateway_busy","submitted":false}"#),
        ));
    };
    if path == "/downloads/android.json" {
        return Some(android_release::serve(downloads).await);
    }
    Some(
        send_file(target, mime, attachment, headers, head, permit)
            .await
            .unwrap_or_else(|_| missing()),
    )
}

async fn send_file(
    target: PathBuf,
    mime: &str,
    attachment: bool,
    headers: &HeaderMap,
    head: bool,
    permit: OwnedSemaphorePermit,
) -> io::Result<Response<Body>> {
    let file = File::open(target).await?;
    let meta = file.metadata().await?;
    if !meta.is_file() {
        return Ok(missing());
    }
    let mut response = Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header("x-content-type-options", "nosniff");
    if attachment {
        response = response.header(header::CACHE_CONTROL, "no-store").header(
            header::CONTENT_DISPOSITION,
            "attachment; filename=\"Codex-Control.apk\"",
        );
    } else {
        response = response.header(header::CACHE_CONTROL, "no-cache");
        if let Some(ts) = meta
            .modified()
            .ok()
            .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
        {
            let tag = format!("\"{:x}-{:x}\"", meta.len(), ts.as_nanos());
            response = response.header(header::ETAG, format!("W/{tag}"));
            if headers
                .get_all(header::IF_NONE_MATCH)
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|v| v.split(','))
                .map(str::trim)
                .any(|s| s == "*" || s.strip_prefix("W/").unwrap_or(s) == tag)
            {
                return Ok(response
                    .status(StatusCode::NOT_MODIFIED)
                    .body(empty())
                    .unwrap());
            }
        }
    }
    let body = if head {
        empty()
    } else {
        FileStream {
            file,
            remaining: meta.len(),
            _permit: permit,
            buf: Vec::new(),
        }
        .boxed_unsync()
    };
    Ok(response
        .header(header::CONTENT_LENGTH, meta.len())
        .body(body)
        .unwrap())
}

// Keep the open file for the whole response. An atomic release swap must
// never change the file underneath a download or its announced length.
struct FileStream {
    file: File,
    _permit: OwnedSemaphorePermit,
    remaining: u64,
    buf: Vec<u8>,
}

impl HttpBody for FileStream {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, io::Error>>> {
        let this = self.get_mut();
        if this.remaining == 0 {
            return Poll::Ready(None);
        }
        let len = this.remaining.min(64 * 1024) as usize;
        this.buf.resize(len, 0);
        let mut chunk = ReadBuf::new(&mut this.buf);
        std::task::ready!(Pin::new(&mut this.file).poll_read(cx, &mut chunk))?;
        let read = chunk.filled().len();
        if read == 0 {
            return Poll::Ready(Some(Err(io::ErrorKind::UnexpectedEof.into())));
        }
        this.remaining -= read as u64;
        this.buf.truncate(read);
        Poll::Ready(Some(Ok(Frame::data(std::mem::take(&mut this.buf).into()))))
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.remaining)
    }
}
