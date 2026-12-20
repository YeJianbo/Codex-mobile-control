//! One pre-bound local pipe per launched host. Only the owning stdio session
//! can provision a pipe. Remote sessions share the bounded worker pools,
//! but have independent channel numbers, output budgets and disconnects.
use super::*;
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use tokio::sync::{mpsc, Notify, OwnedSemaphorePermit, Semaphore};
use tokio::time::timeout;

static ACTIVE: AtomicUsize = AtomicUsize::new(0);
struct Slot;
impl Drop for Slot {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::Relaxed);
    }
}

struct Replies {
    tx: mpsc::Sender<(Vec<u8>, OwnedSemaphorePermit)>,
    budget: Arc<Semaphore>,
    abort: Arc<Notify>,
}
impl io::Write for Replies {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        // Never wait for an unresponsive host while holding a shared worker.
        if let Ok(permit) = self
            .budget
            .clone()
            .try_acquire_many_owned(data.len() as u32)
        {
            if self.tx.try_send((data.to_vec(), permit)).is_ok() {
                return Ok(data.len());
            }
        }
        self.abort.notify_one();
        Err(io::ErrorKind::BrokenPipe.into())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

async fn authenticate(pipe: &mut NamedPipeServer, key: &[u8]) -> io::Result<()> {
    pipe.connect().await?;
    let mut challenge = [0u8; 64];
    pipe.read_exact(&mut challenge[..32]).await?;
    SystemRandom::new()
        .fill(&mut challenge[32..])
        .map_err(|_| io::ErrorKind::Other)?;
    let key = hmac::Key::new(hmac::HMAC_SHA256, key);
    let message = |role: &[u8]| [role, &challenge].concat();
    let response = hmac::sign(&key, &message(b"server"));
    pipe.write_all(&challenge[32..]).await?;
    pipe.write_all(response.as_ref()).await?;
    let mut proof = [0; 32];
    pipe.read_exact(&mut proof).await?;
    hmac::verify(&key, &message(b"client"), &proof)
        .map_err(|_| io::ErrorKind::PermissionDenied.into())
}

pub(super) trait Handler: Send + 'static {
    fn frame(&mut self, frame: Frame<'_>, out: &Arc<Output>);
}

async fn session(mut handler: impl Handler, pipe: NamedPipeServer) {
    let (rx, mut tx) = tokio::io::split(pipe);
    let (sender, mut replies) = mpsc::channel(256);
    let abort = Arc::new(Notify::new());
    let out = Arc::new(Output::with_writer(Box::new(Replies {
        tx: sender,
        budget: Arc::new(Semaphore::new(32 * 1024 * 1024)),
        abort: abort.clone(),
    })));
    let input = async {
        let mut reader = tokio::io::BufReader::new(rx);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            let mut limit = (&mut reader).take(64 * 1024 * 1024 + 1);
            if limit.read_until(b'\n', &mut buf).await.unwrap_or(0) == 0
                || buf.last() != Some(&b'\n')
            {
                break;
            }
            trim_line_end(&mut buf);
            let Some(frame) = std::str::from_utf8(&buf).ok().and_then(parse_frame) else {
                break;
            };
            handler.frame(frame, &out);
        }
    };
    let output = async {
        while let Some((data, _permit)) = replies.recv().await {
            if !matches!(
                timeout(Duration::from_secs(10), tx.write_all(&data)).await,
                Ok(Ok(()))
            ) {
                break;
            }
        }
    };
    tokio::select! {_ = input=>{},_ = output=>{},_ = abort.notified()=>{}}
    out.stop();
}

pub(super) fn offer(out: &Arc<Output>, id: u64, kind: &str, ticket: &str, handler: impl Handler) {
    if id == 0 || ticket.len() != 96 || !ticket.bytes().all(|c| c.is_ascii_hexdigit()) {
        let _ = out.terminal(id, REASON_INVALID);
        return;
    }
    if ACTIVE.fetch_add(1, Ordering::Relaxed) >= 16 {
        ACTIVE.fetch_sub(1, Ordering::Relaxed);
        let _ = out.terminal(id, REASON_OVERLOADED);
        return;
    }
    let slot = Slot;
    let name = format!(r"\\.\pipe\cmc-{kind}-{}", &ticket[..32]);
    let key: Vec<_> = (32..96)
        .step_by(2)
        .map(|i| u8::from_str_radix(&ticket[i..i + 2], 16).unwrap())
        .collect();
    // One IO loop and a bounded blocking pool per binary, even with many hosts.
    static RUNTIME: std::sync::OnceLock<Option<tokio::runtime::Runtime>> =
        std::sync::OnceLock::new();
    let Some(rt) = RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .max_blocking_threads(4)
            .thread_name("cmc-host-pipe")
            .enable_all()
            .build()
            .ok()
    }) else {
        let _ = out.terminal(id, REASON_FAILED);
        return;
    };
    let parent = out.clone();
    rt.spawn(async move {
        let _slot = slot;
        let Ok(mut pipe) = ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .max_instances(1)
            .create(name)
        else {
            let _ = parent.terminal(id, REASON_FAILED);
            return;
        };
        if parent.line(id, b"ready").is_err() || parent.terminal(id, REASON_STOPPED).is_err() {
            return;
        }
        if matches!(
            timeout(Duration::from_secs(15), authenticate(&mut pipe, &key)).await,
            Ok(Ok(()))
        ) {
            session(handler, pipe).await;
        }
    });
}
