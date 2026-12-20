use crate::mux::*;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::io::{self, BufRead, Read, Write};
use std::panic::{self, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};

#[cfg(windows)]
#[path = "host_pipe.rs"]
mod host_pipe;
#[cfg(windows)]
#[path = "host_write.rs"]
mod host_write;

const MAX_WRITE_CHANNELS: usize = 16;
const WRITE_WORKERS: usize = 16;
const WRITE_QUEUE_LINES: usize = 64;
const WRITE_QUEUE_BYTES: usize = 32 * 1024 * 1024;

struct WriteChannel {
    id: u64,
    args: Vec<String>,
    closed: AtomicBool,
    state: Mutex<WriteChannelState>,
    cv: Condvar,
}

struct WriteChannelState {
    queue: VecDeque<Vec<u8>>,
    queued_bytes: usize,
    stopping: Option<&'static str>,
}

impl WriteChannel {
    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
}

struct WriteSchedState {
    channels: HashMap<u64, Arc<WriteChannel>>,
    pending: VecDeque<Arc<WriteChannel>>,
    shutdown: bool,
}

struct WriteShared {
    out: Arc<Output>,
    state: Mutex<WriteSchedState>,
    cv: Condvar,
    done: (Mutex<bool>, Condvar),
    result: Mutex<Option<io::Result<()>>>,
}

struct ChannelReader<'a> {
    channel: &'a WriteChannel,
    line: Vec<u8>,
    position: usize,
}

impl<'a> ChannelReader<'a> {
    fn new(channel: &'a WriteChannel) -> Self {
        Self {
            channel,
            line: Vec::new(),
            position: 0,
        }
    }
}

impl Read for ChannelReader<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        let available = self.fill_buf()?;
        let count = available.len().min(buffer.len());
        buffer[..count].copy_from_slice(&available[..count]);
        self.consume(count);
        Ok(count)
    }
}

impl BufRead for ChannelReader<'_> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        if self.position < self.line.len() {
            return Ok(&self.line[self.position..]);
        }
        self.line.clear();
        self.position = 0;
        let mut state = self.channel.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if self.channel.is_closed() {
                return Ok(&[]);
            }
            if let Some(mut item) = state.queue.pop_front() {
                state.queued_bytes = state.queued_bytes.saturating_sub(item.len() + 1);
                drop(state);
                item.push(b'\n');
                self.line = item;
                self.position = 0;
                return Ok(&self.line[..]);
            }
            if state.stopping.is_some() {
                return Ok(&[]);
            }
            state = self
                .channel
                .cv
                .wait(state)
                .unwrap_or_else(|e| e.into_inner());
        }
    }

    fn consume(&mut self, amount: usize) {
        self.position = (self.position + amount).min(self.line.len());
    }
}

fn mark_write_closed(channel: &WriteChannel) -> bool {
    let mut state = channel.state.lock().unwrap_or_else(|e| e.into_inner());
    if channel.closed.swap(true, Ordering::AcqRel) {
        return false;
    }
    state.queue.clear();
    state.queued_bytes = 0;
    true
}

fn complete_write_close(
    shared: &WriteShared,
    channel: &Arc<WriteChannel>,
    notify_peer: Option<&'static str>,
) {
    channel.cv.notify_all();
    let active = {
        let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if state
            .channels
            .get(&channel.id)
            .is_some_and(|current| Arc::ptr_eq(current, channel))
        {
            state.channels.remove(&channel.id);
            true
        } else {
            false
        }
    };
    if active {
        if let Some(reason) = notify_peer {
            if !shared.out.stopped() {
                let _ = shared.out.terminal(channel.id, reason);
            }
        }
    }
}

fn close_write(
    shared: &WriteShared,
    channel: &Arc<WriteChannel>,
    notify_peer: Option<&'static str>,
) {
    if mark_write_closed(channel) {
        complete_write_close(shared, channel, notify_peer);
    }
}

fn open_write_channel(shared: &WriteShared, id: u64, payload: &str) {
    let value: Value = match serde_json::from_str(payload) {
        Ok(value) => value,
        Err(_) => {
            note_fixed("invalid open");
            let _ = shared.out.terminal(id, REASON_INVALID);
            return;
        }
    };
    #[cfg(windows)]
    if value["lane"] == "hostPipe" {
        host_pipe::offer(
            &shared.out,
            id,
            "write",
            value["args"][0].as_str().unwrap_or(""),
            host_write::HostWriter::default(),
        );
        return;
    }
    let args = match value.get("args") {
        None => Vec::new(),
        Some(Value::Array(items)) => {
            let mut args = Vec::with_capacity(items.len());
            for item in items {
                match item.as_str() {
                    Some(text) => args.push(text.to_owned()),
                    None => {
                        note_fixed("invalid open");
                        let _ = shared.out.terminal(id, REASON_INVALID);
                        return;
                    }
                }
            }
            args
        }
        Some(_) => {
            note_fixed("invalid open");
            let _ = shared.out.terminal(id, REASON_INVALID);
            return;
        }
    };
    let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
    if state.shutdown || state.channels.contains_key(&id) {
        return;
    }
    if state.channels.len() >= MAX_WRITE_CHANNELS {
        drop(state);
        let _ = shared.out.terminal(id, REASON_OVERLOADED);
        return;
    }
    let channel = Arc::new(WriteChannel {
        id,
        args,
        closed: AtomicBool::new(false),
        state: Mutex::new(WriteChannelState {
            queue: VecDeque::new(),
            queued_bytes: 0,
            stopping: None,
        }),
        cv: Condvar::new(),
    });
    state.channels.insert(id, channel.clone());
    state.pending.push_back(channel);
    shared.cv.notify_one();
}

fn enqueue_write(shared: &WriteShared, id: u64, payload: &str) {
    let channel = match shared
        .state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .channels
        .get(&id)
        .cloned()
    {
        Some(channel) => channel,
        None => return,
    };
    let mut state = channel.state.lock().unwrap_or_else(|e| e.into_inner());
    if channel.is_closed() {
        return;
    }
    let bytes = payload.len() + 1;
    if state.queue.len() >= WRITE_QUEUE_LINES
        || state.queued_bytes.saturating_add(bytes) > WRITE_QUEUE_BYTES
    {
        state.stopping = Some(REASON_OVERLOADED);
        drop(state);
        channel.cv.notify_all();
        return;
    }
    if state.stopping.is_some() {
        return;
    }
    state.queue.push_back(payload.as_bytes().to_vec());
    state.queued_bytes += bytes;
    drop(state);
    channel.cv.notify_all();
}

fn close_write_peer(shared: &WriteShared, id: u64) {
    let channel = match shared
        .state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .channels
        .get(&id)
        .cloned()
    {
        Some(channel) => channel,
        None => return,
    };
    let mut state = channel.state.lock().unwrap_or_else(|e| e.into_inner());
    state.stopping.get_or_insert(REASON_STOPPED);
    drop(state);
    channel.cv.notify_one();
}

fn shutdown_write(shared: &WriteShared) {
    shared.out.stop();
    let channels: Vec<Arc<WriteChannel>> = {
        let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        state.shutdown = true;
        state.pending.clear();
        state.channels.drain().map(|(_, channel)| channel).collect()
    };
    for channel in channels {
        mark_write_closed(&channel);
        channel.cv.notify_all();
    }
    shared.cv.notify_all();
}

fn write_worker(
    shared: Arc<WriteShared>,
    handle: fn(&[String], &mut dyn BufRead, &mut dyn Write) -> i32,
) {
    quiet_thread();
    loop {
        let channel = {
            let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if state.shutdown {
                    return;
                }
                match state.pending.pop_front() {
                    Some(channel) => {
                        if channel.is_closed() {
                            continue;
                        }
                        break channel;
                    }
                    None => {
                        state = shared.cv.wait(state).unwrap_or_else(|e| e.into_inner());
                    }
                }
            }
        };
        let outcome = panic::catch_unwind(AssertUnwindSafe(|| {
            let mut reader = ChannelReader::new(&channel);
            let mut writer = RequestLineWriter::new(&shared.out, channel.id, &channel.closed);
            let code = handle(&channel.args, &mut reader, &mut writer);
            let finished = writer.finish();
            (code, finished)
        }));
        if shared.out.stopped() || channel.is_closed() {
            if !channel.is_closed() {
                close_write(&shared, &channel, None);
            }
            continue;
        }
        match outcome {
            Ok((0, Ok(()))) => {
                let reason = channel
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .stopping
                    .unwrap_or(REASON_STOPPED);
                close_write(&shared, &channel, Some(reason));
            }
            Ok(_) => {
                note_fixed("handler failed");
                close_write(&shared, &channel, Some(REASON_FAILED));
            }
            Err(_) => {
                close_write(&shared, &channel, Some(REASON_PANIC));
            }
        }
    }
}

fn write_input_loop(shared: &WriteShared) -> io::Result<()> {
    let stdin = io::stdin();
    let mut input = io::BufReader::new(stdin.lock());
    let mut buffer = Vec::new();
    loop {
        if shared.out.stopped() {
            return Ok(());
        }
        buffer.clear();
        match input.read_until(b'\n', &mut buffer) {
            Ok(0) => return Ok(()),
            Ok(_) => {}
            Err(_) => {
                note_fixed("input failed");
                return Err(io::Error::new(io::ErrorKind::Other, "input failed"));
            }
        }
        if shared.out.stopped() {
            return Ok(());
        }
        trim_line_end(&mut buffer);
        let Ok(line) = std::str::from_utf8(&buffer) else {
            continue;
        };
        let Some(frame) = parse_frame(line) else {
            continue;
        };
        match frame.command {
            b'+' => open_write_channel(shared, frame.channel, frame.payload),
            b'=' => enqueue_write(shared, frame.channel, frame.payload),
            b'-' => close_write_peer(shared, frame.channel),
            _ => {}
        }
    }
}

pub fn serve_write(
    handle: fn(&[String], &mut dyn BufRead, &mut dyn Write) -> i32,
) -> io::Result<()> {
    install_panic_hook();
    let shared = Arc::new(WriteShared {
        out: Arc::new(Output::new()),
        state: Mutex::new(WriteSchedState {
            channels: HashMap::new(),
            pending: VecDeque::new(),
            shutdown: false,
        }),
        cv: Condvar::new(),
        done: (Mutex::new(false), Condvar::new()),
        result: Mutex::new(None),
    });
    for _ in 0..WRITE_WORKERS {
        let worker_shared = shared.clone();
        if let Err(error) =
            spawn_thread("cmc-mux-write", move || write_worker(worker_shared, handle))
        {
            shutdown_write(&shared);
            return Err(error);
        }
    }
    let input_shared = shared.clone();
    if let Err(error) = spawn_thread("cmc-mux-write-in", move || {
        quiet_thread();
        let result = write_input_loop(&input_shared);
        mark_input_done(&input_shared.done, &input_shared.result, result);
    }) {
        shutdown_write(&shared);
        return Err(error);
    }
    wait_input_done(&shared.done, &shared.out);
    let stopped = shared.out.stopped();
    shutdown_write(&shared);
    if stopped {
        return Err(io::Error::new(io::ErrorKind::BrokenPipe, "output closed"));
    }
    take_input_result(&shared.result)
}
