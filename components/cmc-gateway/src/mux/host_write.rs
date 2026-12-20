//! Guest writers have their own per-channel FIFO. Only a frame in progress
//! occupies a blocking worker. The gateway's checkpoint and event loops
//! retain their dedicated threads and cannot be starved by detached hosts.
use super::*;
use crate::peer_proofs;
use rusqlite::Connection;
use std::sync::OnceLock;
use tokio::sync::{mpsc, OwnedSemaphorePermit, Semaphore};

type Request = (Vec<u8>, OwnedSemaphorePermit);

pub(super) struct HostWriter {
    lanes: HashMap<u64, Lane>,
    available: Arc<Semaphore>,
}

impl Default for HostWriter {
    fn default() -> Self {
        // A single SQLite lock must not tie up the entire blocking pool.
        Self {
            lanes: HashMap::new(),
            available: Arc::new(Semaphore::new(2)),
        }
    }
}

struct Lane {
    sender: Option<mpsc::Sender<Request>>,
    overloaded: Arc<AtomicBool>,
}

enum Command {
    Store(Vec<String>),
    Proofs(String, Option<Connection>),
}

impl Command {
    fn parse(payload: &str) -> Option<Self> {
        let open: Value = serde_json::from_str(payload).ok()?;
        let args: Vec<String> = serde_json::from_value(open.get("args")?.clone()).ok()?;
        match args.as_slice() {
            [file, mode] if mode == "--peer-proofs" => Some(Self::Proofs(file.clone(), None)),
            [mode]
                if matches!(
                    mode.as_str(),
                    "--sidebar" | "--followups" | "--uploads" | "--devices" | "--receipts"
                ) =>
            {
                Some(Self::Store(args))
            }
            _ => None,
        }
    }

    fn execute(&mut self, mut bytes: Vec<u8>, out: &mut dyn Write) -> i32 {
        bytes.push(b'\n');
        let mut input = bytes.as_slice();
        match self {
            Self::Store(args) => crate::serve_channel(args, &mut input, out),
            Self::Proofs(file, db) => {
                if db.is_none() {
                    match peer_proofs::open(file.as_ref()) {
                        Ok(connection) => *db = Some(connection),
                        Err(err) => {
                            crate::report_sql(&err);
                            return 1;
                        }
                    }
                }
                peer_proofs::serve(db.as_mut().unwrap(), &mut input, out)
            }
        }
    }
}

impl Lane {
    fn open(mut cmd: Command, id: u64, out: Arc<Output>, available: Arc<Semaphore>) -> Self {
        let (tx, mut rx) = mpsc::channel::<Request>(WRITE_QUEUE_LINES);
        let overloaded = Arc::new(AtomicBool::new(false));
        let overflow = overloaded.clone();
        tokio::spawn(async move {
            let mut reason = REASON_STOPPED;
            while let Some((bytes, permit)) = rx.recv().await {
                let Ok(slot) = available.clone().acquire_owned().await else {
                    return;
                };
                if out.stopped() {
                    return;
                }
                let output = out.clone();
                let task = tokio::task::spawn_blocking(move || {
                    let _slot = slot;
                    let _permit = permit;
                    if output.stopped() {
                        return (cmd, false);
                    }
                    let closed = AtomicBool::new(false);
                    let mut writer = RequestLineWriter::new(&output, id, &closed);
                    let code = cmd.execute(bytes, &mut writer);
                    let ok = code == 0 && writer.finish().is_ok();
                    (cmd, ok)
                });
                match task.await {
                    Ok((next, true)) => cmd = next,
                    Ok(_) => {
                        reason = REASON_FAILED;
                        break;
                    }
                    Err(_) => {
                        reason = REASON_PANIC;
                        break;
                    }
                }
            }
            rx.close();
            if overflow.load(Ordering::Acquire) {
                reason = REASON_OVERLOADED;
            }
            let _ = out.terminal(id, reason);
        });
        Self {
            sender: Some(tx),
            overloaded,
        }
    }

    fn push(&mut self, line: &str) {
        let Some(tx) = self.sender.as_ref() else {
            return;
        };
        static BUDGET: OnceLock<Arc<Semaphore>> = OnceLock::new();
        let budget = BUDGET.get_or_init(|| Arc::new(Semaphore::new(WRITE_QUEUE_BYTES * 2)));
        if line.len() < WRITE_QUEUE_BYTES {
            if let Ok(permit) = budget
                .clone()
                .try_acquire_many_owned((line.len() + 1) as u32)
            {
                if tx.try_send((line.as_bytes().to_vec(), permit)).is_ok() {
                    return;
                }
            }
        }
        // Reject new input but let already accepted frames settle before '-'.
        self.overloaded.store(true, Ordering::Release);
        self.sender.take();
    }
}

impl host_pipe::Handler for HostWriter {
    fn frame(&mut self, frame: Frame<'_>, out: &Arc<Output>) {
        let id = frame.channel;
        match frame.command {
            b'+' => {
                self.lanes
                    .retain(|_, lane| lane.sender.as_ref().is_some_and(|tx| !tx.is_closed()));
                if self.lanes.contains_key(&id) {
                    return;
                }
                if self.lanes.len() >= MAX_WRITE_CHANNELS {
                    let _ = out.terminal(id, REASON_OVERLOADED);
                    return;
                }
                let Some(cmd) = Command::parse(frame.payload) else {
                    let _ = out.terminal(id, REASON_INVALID);
                    return;
                };
                self.lanes
                    .insert(id, Lane::open(cmd, id, out.clone(), self.available.clone()));
            }
            b'=' => {
                if let Some(lane) = self.lanes.get_mut(&id) {
                    lane.push(frame.payload);
                }
            }
            b'-' => {
                self.lanes.remove(&id);
            }
            _ => unreachable!(),
        }
    }
}
