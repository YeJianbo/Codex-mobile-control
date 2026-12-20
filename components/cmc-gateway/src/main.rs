use bytes::Bytes;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full, Limited};
use hyper::{
    body::{Body as _, Incoming},
    client::conn::http1 as client,
    header,
    server::conn::http1 as server,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::Deserialize;
use std::{
    convert::Infallible,
    error::Error,
    io::{self, BufRead, Write},
    net::{IpAddr, Ipv4Addr},
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll},
    time::{Duration, Instant},
};
use tokio::{
    io::copy_bidirectional,
    net::{TcpListener, TcpStream},
    sync::{RwLock, Semaphore},
    time::timeout,
};
use tokio_rustls::{
    rustls::{
        pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer},
        ServerConfig,
    },
    TlsAcceptor,
};

type ErrBox = Box<dyn Error + Send + Sync>;
type Body = UnsyncBoxBody<Bytes, io::Error>;
mod android_release;
mod desktop_index;
mod device_proof;
mod archived_record;
mod archived_threads;
mod direct_reply;
mod direct_route;
mod direct_target;
mod direct_peer_read;
mod codex_goal;
mod preview_file;
mod project_roots;
mod public_files;
mod receipt_read;
mod terminal_history;
mod upload_files;
mod upload_read;
mod web_auth;
mod workflow_dag_read;
mod workspace_collation;
mod workspace_diff;
mod workspace_directory;
mod workspace_read;
pub(crate) use direct_reply::{direct_error, direct_json, direct_response_bytes};
use direct_route::{
    direct_candidate, direct_may_replay, direct_permit, DirectRead, DirectReplay,
    DIRECT_REQUEST_HEADER,
};
use direct_target::{direct_replay_response, direct_target_response};
// One slot per downstream connection. Never pool sockets across clients;
// the Node worker restores the peer address on the upstream socket itself.
const READ_IDLE: Duration = Duration::from_secs(2);
const READ_SLOTS: usize = 48;
struct ReadSlot<B> {
    sender: Option<(Instant, client::SendRequest<B>)>,
    expiry_running: bool,
}

impl<B: Send + 'static> ReadSlot<B> {
    fn park(slot: &Arc<Mutex<Self>>, sender: client::SendRequest<B>) {
        let mut idle = slot.lock().unwrap();
        idle.sender = Some((Instant::now(), sender));
        if idle.expiry_running {
            return;
        }
        idle.expiry_running = true;
        // Only one expiry task per connection, even for a burst of reads.
        // Drop the sender immediately if the downstream goes away.
        let weak = Arc::downgrade(slot);
        tokio::spawn(async move {
            let mut wait = READ_IDLE;
            loop {
                tokio::time::sleep(wait).await;
                let Some(slot) = weak.upgrade() else { return };
                let mut idle = slot.lock().unwrap();
                if let Some((at, _)) = &idle.sender {
                    if let Some(remaining) = READ_IDLE.checked_sub(at.elapsed()) {
                        wait = remaining;
                        continue;
                    }
                }
                idle.sender = None;
                idle.expiry_running = false;
                return;
            }
        });
    }
}

// Measure idle time from the end of the upstream body, not its headers.
// A cancelled or failed stream drops its sender without parking it.
struct ReadBody<B> {
    body: Incoming,
    slot: Arc<Mutex<ReadSlot<B>>>,
    sender: Option<client::SendRequest<B>>,
}

impl<B: Send + Unpin + 'static> hyper::body::Body for ReadBody<B> {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<hyper::body::Frame<Bytes>, hyper::Error>>> {
        let frame = Pin::new(&mut self.body).poll_frame(cx);
        let done = match &frame {
            Poll::Ready(None) => true,
            Poll::Ready(Some(Ok(part))) => part.is_trailers() || self.body.is_end_stream(),
            _ => false,
        };
        if done {
            if let Some(sender) = self.sender.take() {
                ReadSlot::park(&self.slot, sender);
            }
        }
        frame
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> hyper::body::SizeHint {
        self.body.size_hint()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    #[serde(skip)]
    sessions: Arc<RwLock<web_auth::WebAuth>>,
    host: String,
    port: u16,
    upstream_port: u16,
    worker_pid: Option<u32>,
    desktop_index_file: Option<String>,
    codex_goal_file: Option<String>,
    state_store_file: Option<String>,
    cross_harness_file: Option<String>,
    workflow_dag_file: Option<String>,
    command_receipts_file: Option<String>,
    probe_log: Option<std::path::PathBuf>,
    secret: String,
    public_proxy_secret: Option<String>,
    server_root: std::path::PathBuf,
    downloads_dir: std::path::PathBuf,
    uploads_dir: Option<std::path::PathBuf>,
    cert_path: Option<String>,
    key_path: Option<String>,
}

impl Config {
    fn uploads_dir(&self) -> std::path::PathBuf {
        if let Some(dir) = &self.uploads_dir {
            if !dir.as_os_str().is_empty() {
                return dir.clone();
            }
        }
        let base = match std::env::var_os("CODEX_MOBILE_CONTROL_HOME")
            .filter(|value| !value.is_empty())
        {
            Some(home) => std::path::PathBuf::from(home),
            None => user_home().join(".codex-mobile-control"),
        };
        base.join("uploads")
    }
}

fn user_home() -> std::path::PathBuf {
    #[cfg(windows)]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()) {
            return std::path::PathBuf::from(profile);
        }
        let mut home = std::path::PathBuf::from(std::env::var_os("HOMEDRIVE").unwrap_or_default());
        home.push(std::env::var_os("HOMEPATH").unwrap_or_default());
        home
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .filter(|value| !value.is_empty())
            .map(std::path::PathBuf::from)
            .unwrap_or_default()
    }
}

struct Gateway {
    cfg: Config,
    // Metadata is public. All other responses, including user data, stay uncached.
    health: RwLock<Option<(Instant, Bytes)>>,
    public_files: Arc<Semaphore>,
    reads: Semaphore,
    read_waiters: Semaphore,
    writes: Semaphore,
    receipt_slots: Semaphore,
    receipt_waiters: Semaphore,
    upgrades: Semaphore,
    upgrade_waiters: Semaphore,
}

fn fixed(status: StatusCode, bytes: Bytes) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(
            Full::new(bytes)
                .map_err(|never| match never {})
                .boxed_unsync(),
        )
        .unwrap()
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ControlRequest {
    Proof(device_proof::Request),
    Web {
        #[serde(rename = "authId")]
        id: u64,
        #[serde(flatten)]
        command: serde_json::Value,
    },
}

fn serve_control(sessions: Arc<RwLock<web_auth::WebAuth>>) -> io::Result<()> {
    let mut verifier = device_proof::Verifier::default();
    for line in io::stdin().lock().lines() {
        let Ok(command) = serde_json::from_str::<ControlRequest>(&line?) else {
            continue;
        };
        let response = match command {
            ControlRequest::Proof(req) => {
                let id = req.proof_id;
                let ok = verifier.verify(req).is_some();
                serde_json::json!({"proofId":id,"ok":ok})
            }
            ControlRequest::Web { id, command } => {
                let result = sessions.blocking_write().handle(&command);
                serde_json::json!({"authId":id,"result":result})
            }
        };
        let mut out = io::stdout().lock();
        writeln!(out, "{response}")?;
        out.flush()?;
    }
    Ok(())
}

// Resolve ordinary browser cookies on the way to the worker. Never block a
// Tokio thread on a busy registry. The private pipe handles contention and
// noncanonical Cookie encodings. The worker still checks origin and revocation.
fn browser_session(cfg: &Config, headers: &hyper::HeaderMap) -> Option<header::HeaderValue> {
    if headers.contains_key(header::AUTHORIZATION) || headers.contains_key(header::UPGRADE) {
        return None;
    }
    let mut cookies = headers.get_all(header::COOKIE).iter();
    let cookie = cookies.next()?.to_str().ok()?;
    if cookies.next().is_some() {
        return None;
    }
    let mut ids = cookie.split(';').filter_map(|part| {
        let (key, value) = part.split_once('=')?;
        (key.trim() == "cmc_session").then(|| value.trim())
    });
    let id = ids.next()?;
    if ids.next().is_some() || !credential_id(id) {
        return None;
    }
    let entry = cfg.sessions.try_read().ok()?.browser_session(id);
    let Some(entry) = entry else {
        return Some(header::HeaderValue::from_static("null"));
    };
    header::HeaderValue::from_str(&entry.to_string()).ok()
}

// Only spend the first URLSearchParams ticket on /ws. Leave ambiguous
// encodings to the worker parser; explicit Authorization takes precedence.
async fn websocket_ticket<B>(cfg: &Config, req: &Request<B>) -> Option<header::HeaderValue> {
    if req.method() != Method::GET
        || req.uri().path() != "/ws"
        || req.headers().contains_key(header::AUTHORIZATION)
        || !req
            .headers()
            .get(header::UPGRADE)?
            .as_bytes()
            .eq_ignore_ascii_case(b"websocket")
        || !req.headers().contains_key(header::SEC_WEBSOCKET_KEY)
    {
        return None;
    }
    for pair in req.uri().query()?.split('&') {
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        if name.contains('%') {
            return None;
        }
        if name != "ticket" {
            continue;
        }
        if !credential_id(value) {
            return None;
        }
        // No expiry sweeps on a Tokio worker. Only this ticket is consumed.
        let grant = cfg.sessions.write().await.take_ticket(value);
        let entry = serde_json::json!({"ticket":value,"grant":grant});
        return header::HeaderValue::from_str(&entry.to_string()).ok();
    }
    None
}

fn credential_id(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

async fn forward<B>(
    cfg: &Config,
    ip: IpAddr,
    mut req: Request<B>,
    slot: Option<&Arc<Mutex<ReadSlot<B>>>>,
    direct: Option<&str>,
) -> Result<Response<Body>, ErrBox>
where
    B: hyper::body::Body<Data = Bytes> + Send + Unpin + 'static,
    B::Error: Into<ErrBox> + Send + Sync,
{
    let ticket = websocket_ticket(cfg, &req).await;
    let headers = req.headers_mut();
    for name in headers
        .keys()
        .filter(|k| k.as_str().starts_with("x-cmc-core-"))
        .cloned()
        .collect::<Vec<_>>()
    {
        headers.remove(name);
    }
    if headers.remove("x-public-proxy-secret").is_some() {
        headers.insert("x-cmc-core-public", header::HeaderValue::from_static("1"));
    } else {
        headers.remove("x-public-request-target");
    }
    if let Some(ticket) = ticket {
        headers.insert("x-cmc-core-ticket", ticket);
    } else if let Some(session) = browser_session(cfg, headers) {
        headers.insert("x-cmc-core-session", session);
    }
    headers.insert("x-cmc-core-secret", cfg.secret.parse()?);
    headers.insert("x-cmc-core-ip", ip.to_string().parse()?);
    if let Some(nonce) = direct {
        headers.insert(DIRECT_REQUEST_HEADER, nonce.parse()?);
    }
    let cached = slot
        .and_then(|s| s.lock().unwrap().sender.take())
        .filter(|(at, sender)| at.elapsed() < READ_IDLE && sender.is_ready());
    let (sender, res) = 'send: {
        if let Some((_, mut sender)) = cached {
            match sender.try_send_request(req).await {
                Ok(res) => break 'send (sender, res),
                // A FIN can race is_ready(). Hyper only returns the request
                // before serialization. Never replay a dispatched request.
                Err(mut error) => match error.take_message() {
                    Some(unsent) => req = unsent,
                    None => return Err(error.into_error().into()),
                },
            }
        }
        let socket = TcpStream::connect((Ipv4Addr::LOCALHOST, cfg.upstream_port)).await?;
        socket.set_nodelay(true)?;
        let (mut sender, conn) = client::handshake(TokioIo::new(socket)).await?;
        tokio::spawn(async move {
            let _ = conn.with_upgrades().await;
        });
        let res = sender.send_request(req).await?;
        (sender, res)
    };
    if let Some(slot) = slot {
        if !res.headers().contains_key(header::UPGRADE)
            && !res
                .headers()
                .get(header::CONNECTION)
                .is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"close"))
        {
            if !res.body().is_end_stream() {
                return Ok(res.map(|body| {
                    ReadBody {
                        body,
                        slot: slot.clone(),
                        sender: Some(sender),
                    }
                    .map_err(io::Error::other)
                    .boxed_unsync()
                }));
            }
            ReadSlot::park(slot, sender);
        }
    }
    Ok(res.map(|body| body.map_err(io::Error::other).boxed_unsync()))
}


async fn probe(state: &Gateway) -> Result<(), ErrBox> {
    let req = Request::get("/health")
        .header(header::HOST, "localhost")
        .body(Full::new(Bytes::new()))?;
    let res = forward(&state.cfg, Ipv4Addr::LOCALHOST.into(), req, None, None).await?;
    if !res.status().is_success() {
        return Err("worker unhealthy".into());
    }
    let bytes = Limited::new(res.into_body(), 128 * 1024)
        .collect()
        .await?
        .to_bytes();
    let mut value: serde_json::Value = serde_json::from_slice(&bytes)?;
    if value["ok"] != true {
        return Err("worker not ready".into());
    }
    value["gatewayTransport"] = "rust".into();
    *state.health.write().await = Some((Instant::now(), serde_json::to_vec(&value)?.into()));
    Ok(())
}

// Authenticate the proxy on every request, including WebSocket upgrades.
fn proxy_authorized(headers: &hyper::HeaderMap, secret: Option<&str>) -> bool {
    use subtle::ConstantTimeEq;
    let mut supplied = headers.get_all("x-public-proxy-secret").iter();
    let Some(value) = supplied.next() else {
        return true;
    };
    let Some(expected) = secret.filter(|s| !s.is_empty()) else {
        return false;
    };
    supplied.next().is_none()
        && headers
            .get_all("x-public-request-target")
            .iter()
            .nth(1)
            .is_none()
        && bool::from(value.as_bytes().ct_eq(expected.as_bytes()))
}

async fn route(
    state: Arc<Gateway>,
    ip: IpAddr,
    read_slot: Arc<Mutex<ReadSlot<Incoming>>>,
    mut req: Request<Incoming>,
) -> Result<Response<Body>, Infallible> {
    let path = req.uri().path();
    if req.uri().authority().is_some() || !path.starts_with('/') || req.method() == Method::CONNECT
    {
        return Ok(fixed(
            StatusCode::BAD_REQUEST,
            Bytes::from_static(br#"{"error":"invalid_target"}"#),
        ));
    }
    if !proxy_authorized(req.headers(), state.cfg.public_proxy_secret.as_deref()) {
        return Ok(fixed(
            StatusCode::UNAUTHORIZED,
            Bytes::from_static(br#"{"error":"unauthorized"}"#),
        ));
    }
    if path == "/health" && (req.method() == Method::GET || req.method() == Method::HEAD) {
        if let Some((last, bytes)) = &*state.health.read().await {
            let age = last.elapsed().as_secs();
            if age < 10 {
                let mut resp = fixed(StatusCode::OK, bytes.clone());
                resp.headers_mut().insert("x-cmc-worker-age", age.into());
                return Ok(resp);
            }
        }
        return Ok(fixed(
            StatusCode::SERVICE_UNAVAILABLE,
            Bytes::from_static(br#"{"ok":false,"error":"worker_unavailable"}"#),
        ));
    }
    let ws = req
        .headers()
        .get(header::UPGRADE)
        .is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"websocket"));
    let read = matches!(*req.method(), Method::GET | Method::HEAD);
    let reuse = read && !ws && req.body().is_end_stream();
    if reuse {
        if let Some(response) = public_files::serve(
            &state.cfg.server_root,
            &state.cfg.downloads_dir,
            &state.public_files,
            path,
            req.headers(),
            req.method() == Method::HEAD,
        )
        .await
        {
            return Ok(response);
        }
    }
    // Short read-state posts can arrive together after a reconnect. Queue
    // only this class and leave capacity for prompts, approvals and stops.
    let receipt = !ws
        && req.method() == Method::POST
        && path
            .strip_prefix("/api/threads/")
            .and_then(|rest| rest.split_once('/'))
            .is_some_and(|(id, action)| !id.is_empty() && matches!(action, "read" | "unread"));
    // Absorb one more wave of short reads during reconnects. Waiting holds
    // no upstream socket and never borrows write or handshake capacity.
    let (pool, queue) = if ws {
        (
            &state.upgrades,
            Some((&state.upgrade_waiters, Duration::from_millis(750))),
        )
    } else if receipt {
        (
            &state.receipt_slots,
            Some((&state.receipt_waiters, Duration::from_millis(350))),
        )
    } else if read {
        (
            &state.reads,
            reuse.then_some((&state.read_waiters, Duration::from_millis(150))),
        )
    } else {
        (&state.writes, None)
    };
    let slot = match pool.try_acquire() {
        Ok(permit) => Some(permit),
        Err(_) => match queue
            .and_then(|(waiters, budget)| waiters.try_acquire().ok().map(|permit| (permit, budget)))
        {
            Some((_waiting, budget)) => timeout(budget, pool.acquire())
                .await
                .ok()
                .and_then(Result::ok),
            None => None,
        },
    };
    // The eight receipt slots are a subset of the normal write budget.
    // Do not queue a second time if unrelated writes already fill it.
    let write_slot = if receipt && slot.is_some() {
        state.writes.try_acquire().ok()
    } else {
        None
    };
    if slot.is_none() || receipt && write_slot.is_none() {
        return Ok(fixed(
            StatusCode::SERVICE_UNAVAILABLE,
            Bytes::from_static(br#"{"error":"gateway_busy","submitted":false}"#),
        ));
    };
    let direct = direct_candidate(&state.cfg, &req);
    let upgrade = ws.then(|| hyper::upgrade::on(&mut req));
    if !ws {
        req.headers_mut().remove(header::UPGRADE);
        req.headers_mut().remove(header::CONNECTION);
    }
    req.headers_mut().remove("proxy-connection");
    req.headers_mut().remove("proxy-authorization");
    let replay = direct
        .as_ref()
        .filter(|read| direct_may_replay(&read.target))
        .map(|_| DirectReplay {
            method: req.method().clone(),
            uri: req.uri().clone(),
            version: req.version(),
            headers: req.headers().clone(),
        });
    // A disconnected caller must never trigger an automatic replay of a submission.
    let reply = timeout(
        Duration::from_secs(if ws { 10 } else { 360 }),
        forward(
            &state.cfg,
            ip,
            req,
            reuse.then_some(&read_slot),
            direct.as_ref().map(|read| read.nonce.as_str()),
        ),
    )
    .await;
    let mut res = match reply {
        Ok(Ok(r)) => r,
        _ => {
            return Ok(fixed(
                StatusCode::BAD_GATEWAY,
                Bytes::from_static(
                    br#"{"error":"worker_connection_lost","submission":"uncertain"}"#,
                ),
            ))
        }
    };
    if let Some(direct) = direct {
        if direct_permit(&res, &direct.nonce) {
            let workspace_file = res.headers_mut().remove("x-cmc-core-workspace-file");
            drop(res);
            let DirectRead {
                target,
                head,
                range,
                ..
            } = direct;
            let response = match direct_target_response(&state.cfg, target, range, head, workspace_file).await {
                Ok(response) => response,
                Err(()) => match replay {
                    Some(replay) => direct_replay_response(&state.cfg, ip, replay).await,
                    None => direct_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "internal_server_error",
                        head,
                    ),
                },
            };
            return Ok(response);
        }
    }
    let core_headers: Vec<_> = res
        .headers()
        .keys()
        .filter(|name| name.as_str().starts_with("x-cmc-core-"))
        .cloned()
        .collect();
    for name in core_headers {
        res.headers_mut().remove(name);
    }
    if res.status() == StatusCode::SWITCHING_PROTOCOLS {
        if let Some(client) = upgrade {
            let server = hyper::upgrade::on(&mut res);
            tokio::spawn(async move {
                if let Ok((a, b)) = tokio::try_join!(client, server) {
                    let _ = copy_bidirectional(&mut TokioIo::new(a), &mut TokioIo::new(b)).await;
                }
            });
        }
    } else {
        res.headers_mut().remove(header::CONNECTION);
        res.headers_mut().remove("keep-alive");
    }
    Ok(res)
}

async fn serve<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin + 'static>(
    stream: T,
    state: Arc<Gateway>,
    ip: IpAddr,
) {
    let slot = Arc::new(Mutex::new(ReadSlot {
        sender: None,
        expiry_running: false,
    }));
    let svc = service_fn(move |req| route(state.clone(), ip, slot.clone(), req));
    let _ = server::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(20))
        .max_buf_size(65536)
        .serve_connection(TokioIo::new(stream), svc)
        .with_upgrades()
        .await;
}

#[tokio::main(worker_threads = 2)]
async fn main() -> Result<(), ErrBox> {
    let mut line = String::new();
    io::stdin().lock().read_line(&mut line)?;
    let cfg: Config = serde_json::from_str(&line)?;
    if cfg.secret.len() != 64 || !cfg.secret.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("invalid worker credential".into());
    }
    let sessions = Arc::clone(&cfg.sessions);
    std::thread::spawn(move || {
        let _ = serve_control(sessions);
        std::process::exit(0);
    });
    let (tls, certificate_pin) = match (&cfg.cert_path, &cfg.key_path) {
        (Some(cert), Some(key)) => {
            let chain = CertificateDer::pem_file_iter(cert)?.collect::<Result<Vec<_>, _>>()?;
            let leaf = chain.first().ok_or("empty TLS certificate chain")?;
            let digest = ring::digest::digest(&ring::digest::SHA256, leaf.as_ref());
            let pin: String = digest.as_ref().iter().map(|b| format!("{b:02X}")).collect();
            let config = ServerConfig::builder_with_provider(Arc::new(
                tokio_rustls::rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(chain, PrivateKeyDer::from_pem_file(key)?)?;
            (Some(TlsAcceptor::from(Arc::new(config))), Some(pin))
        }
        (None, None) => (None, None),
        _ => return Err("incomplete TLS settings".into()),
    };
    let listener = TcpListener::bind((cfg.host.as_str(), cfg.port)).await?;
    let state = Arc::new(Gateway {
        cfg,
        health: RwLock::new(None),
        public_files: Arc::new(Semaphore::new(READ_SLOTS)),
        reads: Semaphore::new(READ_SLOTS),
        read_waiters: Semaphore::new(READ_SLOTS),
        writes: Semaphore::new(24),
        receipt_slots: Semaphore::new(8),
        receipt_waiters: Semaphore::new(56),
        upgrades: Semaphore::new(16),
        upgrade_waiters: Semaphore::new(48),
    });
    timeout(Duration::from_secs(5), probe(&state)).await??;
    let monitor = state.clone();
    tokio::spawn(async move {
        let mut last_ok = std::time::SystemTime::now();
        let mut last_failure: Option<Instant> = None;
        let mut pending_log: Option<tokio::task::JoinHandle<()>> = None;
        loop {
            let interval = Duration::from_secs(2);
            let due = Instant::now() + interval;
            tokio::time::sleep(interval).await;
            let start = Instant::now();
            let late = start.saturating_duration_since(due);
            // Windows can take just over two seconds to surface WSAECONNREFUSED.
            let budget = if cfg!(windows) {
                Duration::from_secs(3)
            } else {
                interval
            };
            let result = timeout(budget, probe(&monitor)).await;
            let elapsed = start.elapsed();
            let now = std::time::SystemTime::now();
            let outcome = match result {
                Ok(Ok(())) => {
                    let recovered = last_failure.take().is_some();
                    last_ok = now;
                    if !recovered && late.max(elapsed) < Duration::from_millis(250) {
                        continue;
                    }
                    if recovered {
                        "recovered"
                    } else {
                        "ok"
                    }
                }
                Ok(Err(error)) => match error.downcast_ref::<io::Error>().map(io::Error::kind) {
                    Some(io::ErrorKind::ConnectionRefused) => "refused",
                    Some(io::ErrorKind::TimedOut) => "timeout",
                    _ => "failed",
                },
                Err(_) => "timeout",
            };
            let at = now
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis();
            if outcome == "ok" {
                eprintln!(
                    "probe at_ms={at} rust_late_ms={} worker_ms={} outcome=ok",
                    late.as_millis(),
                    elapsed.as_millis()
                );
                continue;
            }
            if outcome != "recovered" {
                if last_failure.is_some_and(|t| t.elapsed() < Duration::from_secs(30)) {
                    continue;
                }
                last_failure = Some(Instant::now());
            }
            // Node drains stderr. Keep incident evidence even if its event loop
            // stalls, without queuing disk operations behind a blocked write.
            if pending_log.as_ref().is_some_and(|job| !job.is_finished()) {
                continue;
            }
            let Some(file) = monitor.cfg.probe_log.clone() else {
                continue;
            };
            let event = serde_json::json!({
                "atMs": at, "outcome": outcome, "rustPid": std::process::id(),
                "workerPid": monitor.cfg.worker_pid, "workerPort": monitor.cfg.upstream_port,
                "rustLateMs": late.as_millis(), "workerMs": elapsed.as_millis(),
                "lastSuccessMs": last_ok.duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis()
            });
            pending_log = Some(tokio::task::spawn_blocking(move || {
                let rotate = file.metadata().is_ok_and(|m| m.len() >= 256 * 1024);
                if let Ok(mut out) = std::fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .append(!rotate)
                    .truncate(rotate)
                    .open(file)
                {
                    let _ = writeln!(out, "{event}");
                }
            }));
        }
    });
    if let Some(pin) = certificate_pin {
        println!("TLS-SHA256 {pin}");
    }
    println!("READY");
    io::stdout().flush()?;
    loop {
        let (socket, peer) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(err) => {
                eprintln!("accept error: {err}");
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let _ = socket.set_nodelay(true);
        let state = state.clone();
        let tls = tls.clone();
        tokio::spawn(async move {
            if let Some(tls) = tls {
                if let Ok(Ok(stream)) = timeout(Duration::from_secs(10), tls.accept(socket)).await {
                    serve(stream, state, peer.ip()).await;
                }
            } else {
                serve(socket, state, peer.ip()).await;
            }
        });
    }
}
