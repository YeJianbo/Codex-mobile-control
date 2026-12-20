use crate::mux::*;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::io::{self, BufRead, Write};
use std::panic::{self, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};

#[cfg(windows)]
#[path = "host_pipe.rs"]
mod host_pipe;

// (owner connection, channel number local to that connection)
type ChannelId = (u64, u64);

const GROUP_FAST: usize = 0;
const GROUP_HISTORY: usize = 1;
const GROUP_SLOW: usize = 2;
const FAST_WORKERS: usize = 4;
const HISTORY_WORKERS: usize = 2;
const SLOW_WORKERS: usize = 2;
const READ_FAST_LIMIT: usize = 256;
const READ_HISTORY_LIMIT: usize = 32;
const READ_SLOW_LIMIT: usize = 32;

struct ReadChannel {
    id: ChannelId,
    out: Arc<Output>,
    group: usize,
    closed: AtomicBool,
    state: Mutex<ReadChannelState>,
}

struct ReadChannelState {
    queue: VecDeque<String>,
    scheduled: bool,
    stopping: Option<&'static str>,
}

struct ReadGroup {
    state: Mutex<ReadGroupState>,
    cv: Condvar,
    limit: usize,
}

struct ReadGroupState {
    ready: VecDeque<Arc<ReadChannel>>,
    queued: usize,
    bytes: usize,
    shutdown: bool,
}

impl ReadGroup {
    fn new(limit: usize) -> Self {
        Self {
            state: Mutex::new(ReadGroupState {
                ready: VecDeque::new(),
                queued: 0,
                bytes: 0,
                shutdown: false,
            }),
            cv: Condvar::new(),
            limit,
        }
    }
}

struct ReadShared {
    out: Arc<Output>,
    channels: Mutex<HashMap<ChannelId, Arc<ReadChannel>>>,
    groups: [Arc<ReadGroup>; 3],
    done: (Mutex<bool>, Condvar),
    result: Mutex<Option<io::Result<()>>>,
}

fn lane_group(lane: &str) -> usize {
    match lane {
        "history" | "events" | "conversations" | "dshInventory" => GROUP_HISTORY,
        "workspaceDiff" | "cliPaths" | "agyStatus" => GROUP_SLOW,
        _ => GROUP_FAST,
    }
}

#[cfg(windows)]
struct HostReader {
    owner: Arc<ReadShared>,
    peer: u64,
}

#[cfg(windows)]
impl host_pipe::Handler for HostReader {
    fn frame(&mut self, frame: Frame<'_>, out: &Arc<Output>) {
        let id = (self.peer, frame.channel);
        match frame.command {
            b'+' => open_read_channel(&self.owner, id, out, frame.payload),
            b'=' => enqueue_read(&self.owner, id, frame.payload),
            b'-' => close_read_peer(&self.owner, id),
            _ => unreachable!(),
        }
    }
}

#[cfg(windows)]
impl Drop for HostReader {
    fn drop(&mut self) {
        let ids: Vec<_> = self
            .owner
            .channels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .filter(|id| id.0 == self.peer)
            .copied()
            .collect();
        for id in ids {
            close_read_peer(&self.owner, id);
        }
    }
}

fn open_read_channel(shared: &Arc<ReadShared>, id: ChannelId, out: &Arc<Output>, payload: &str) {
    let lane = match serde_json::from_str::<Value>(payload) {
        Ok(value) => {
            let lane = value.get("lane").and_then(Value::as_str).unwrap_or("");
            #[cfg(windows)]
            if id.0 == 0 && lane == "hostPipe" {
                host_pipe::offer(
                    out,
                    id.1,
                    "read",
                    value["args"][0].as_str().unwrap_or(""),
                    HostReader {
                        owner: shared.clone(),
                        peer: id.1,
                    },
                );
                return;
            }
            lane.to_owned()
        }
        Err(_) => {
            note_fixed("invalid open");
            let _ = out.terminal(id.1, REASON_INVALID);
            return;
        }
    };
    let group = lane_group(&lane);
    let mut channels = shared.channels.lock().unwrap_or_else(|e| e.into_inner());
    if channels.contains_key(&id) {
        return;
    }
    if id.0 != 0 && channels.keys().filter(|key| key.0 == id.0).count() >= 128 {
        drop(channels);
        let _ = out.terminal(id.1, REASON_OVERLOADED);
        return;
    }
    channels.insert(
        id,
        Arc::new(ReadChannel {
            id,
            out: out.clone(),
            group,
            closed: AtomicBool::new(false),
            state: Mutex::new(ReadChannelState {
                queue: VecDeque::new(),
                scheduled: false,
                stopping: None,
            }),
        }),
    );
}

fn unlink_read(shared: &ReadShared, channel: &Arc<ReadChannel>, reason: &'static str) {
    let active = {
        let mut channels = shared.channels.lock().unwrap_or_else(|e| e.into_inner());
        if channels
            .get(&channel.id)
            .is_some_and(|current| Arc::ptr_eq(current, channel))
        {
            channels.remove(&channel.id);
            true
        } else {
            false
        }
    };
    if active {
        let _ = channel.out.terminal(channel.id.1, reason);
    }
}

// A terminal frame means the handler has returned, even for cache writes
// issued through a read lane. A queued worker owns the final acknowledgement.
fn terminate_read(shared: &ReadShared, channel: &Arc<ReadChannel>, reason: &'static str) {
    let (dropped, bytes, scheduled) = {
        let mut state = channel.state.lock().unwrap_or_else(|e| e.into_inner());
        if channel.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        state.stopping = Some(reason);
        let bytes = state.queue.iter().map(String::len).sum::<usize>();
        let dropped = state.queue.len();
        state.queue.clear();
        (dropped, bytes, state.scheduled)
    };
    if dropped > 0 {
        let mut group = shared.groups[channel.group]
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        group.queued = group.queued.saturating_sub(dropped);
        group.bytes = group.bytes.saturating_sub(bytes);
    }
    if !scheduled {
        unlink_read(shared, channel, reason);
    }
}

fn enqueue_read(shared: &ReadShared, id: ChannelId, payload: &str) {
    let channel = match shared
        .channels
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&id)
        .cloned()
    {
        Some(channel) => channel,
        None => return,
    };
    let group_id = channel.group;
    let group = &shared.groups[group_id];
    let mut state = channel.state.lock().unwrap_or_else(|e| e.into_inner());
    if channel.closed.load(Ordering::Acquire) {
        return;
    }
    let mut group_state = group.state.lock().unwrap_or_else(|e| e.into_inner());
    if group_state.shutdown {
        return;
    }
    if group_state.queued >= group.limit
        || group_state.bytes.saturating_add(payload.len()) > 64 * 1024 * 1024
    {
        drop(group_state);
        drop(state);
        terminate_read(shared, &channel, REASON_OVERLOADED);
        return;
    }
    if !state.scheduled {
        state.scheduled = true;
        group_state.ready.push_back(channel.clone());
        group.cv.notify_one();
    }
    state.queue.push_back(payload.to_owned());
    group_state.queued += 1;
    group_state.bytes += payload.len();
}

fn close_read_peer(shared: &ReadShared, id: ChannelId) {
    let channel = shared
        .channels
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&id)
        .cloned();
    if let Some(channel) = channel {
        terminate_read(shared, &channel, REASON_STOPPED);
    }
}

fn shutdown_read(shared: &ReadShared) {
    shared.out.stop();
    let channels: Vec<Arc<ReadChannel>> = {
        let mut map = shared.channels.lock().unwrap_or_else(|e| e.into_inner());
        map.drain().map(|(_, channel)| channel).collect()
    };
    for channel in channels {
        let dropped = {
            let mut state = channel.state.lock().unwrap_or_else(|e| e.into_inner());
            if channel.closed.swap(true, Ordering::AcqRel) {
                0
            } else {
                let dropped = state.queue.len();
                state.queue.clear();
                dropped
            }
        };
        if dropped > 0 {
            let mut group = shared.groups[channel.group]
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            group.queued = group.queued.saturating_sub(dropped);
        }
    }
    for group in &shared.groups {
        let mut state = group.state.lock().unwrap_or_else(|e| e.into_inner());
        state.shutdown = true;
        state.ready.clear();
        state.queued = 0;
        drop(state);
        group.cv.notify_all();
    }
}

fn read_worker(
    shared: Arc<ReadShared>,
    group_id: usize,
    handle: fn(&str, &mut dyn Write) -> io::Result<()>,
) {
    quiet_thread();
    loop {
        let channel = {
            let group = &shared.groups[group_id];
            let mut state = group.state.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if state.shutdown {
                    return;
                }
                if let Some(channel) = state.ready.pop_front() {
                    break channel;
                }
                state = group.cv.wait(state).unwrap_or_else(|e| e.into_inner());
            }
        };
        loop {
            let request = {
                let mut state = channel.state.lock().unwrap_or_else(|e| e.into_inner());
                if channel.closed.load(Ordering::Acquire) {
                    state.scheduled = false;
                    let reason = state.stopping.unwrap_or(REASON_STOPPED);
                    drop(state);
                    unlink_read(&shared, &channel, reason);
                    break;
                }
                match state.queue.pop_front() {
                    Some(request) => request,
                    None => {
                        state.scheduled = false;
                        break;
                    }
                }
            };
            if !channel.out.stopped() && !channel.closed.load(Ordering::Acquire) {
                let outcome = panic::catch_unwind(AssertUnwindSafe(|| {
                    let mut writer =
                        RequestLineWriter::new(&channel.out, channel.id.1, &channel.closed);
                    let result = handle(&request, &mut writer);
                    let finished = writer.finish();
                    (result, finished)
                }));
                match outcome {
                    Ok((Ok(()), Ok(()))) => {}
                    Ok(_) => {
                        if !channel.out.stopped() && !channel.closed.load(Ordering::Acquire) {
                            note_fixed("request failed");
                            terminate_read(&shared, &channel, REASON_FAILED);
                        }
                    }
                    Err(_) => {
                        if !channel.out.stopped() && !channel.closed.load(Ordering::Acquire) {
                            terminate_read(&shared, &channel, REASON_PANIC);
                        }
                    }
                }
            }
            {
                let mut state = shared.groups[group_id]
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                state.queued = state.queued.saturating_sub(1);
                state.bytes = state.bytes.saturating_sub(request.len());
            }
            if shared.out.stopped() {
                break;
            }
        }
    }
}

fn read_input_loop(shared: &Arc<ReadShared>) -> io::Result<()> {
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
        let id = (0, frame.channel);
        match frame.command {
            b'+' => open_read_channel(shared, id, &shared.out, frame.payload),
            b'=' => enqueue_read(shared, id, frame.payload),
            b'-' => close_read_peer(shared, id),
            _ => {}
        }
    }
}

pub fn serve_read(handle: fn(&str, &mut dyn Write) -> io::Result<()>) -> io::Result<()> {
    install_panic_hook();
    let shared = Arc::new(ReadShared {
        out: Arc::new(Output::new()),
        channels: Mutex::new(HashMap::new()),
        groups: [
            Arc::new(ReadGroup::new(READ_FAST_LIMIT)),
            Arc::new(ReadGroup::new(READ_HISTORY_LIMIT)),
            Arc::new(ReadGroup::new(READ_SLOW_LIMIT)),
        ],
        done: (Mutex::new(false), Condvar::new()),
        result: Mutex::new(None),
    });
    for (group_id, workers) in [
        (GROUP_FAST, FAST_WORKERS),
        (GROUP_HISTORY, HISTORY_WORKERS),
        (GROUP_SLOW, SLOW_WORKERS),
    ] {
        for _ in 0..workers {
            let worker_shared = shared.clone();
            if let Err(error) = spawn_thread("cmc-mux-read", move || {
                read_worker(worker_shared, group_id, handle)
            }) {
                shutdown_read(&shared);
                return Err(error);
            }
        }
    }
    let input_shared = shared.clone();
    if let Err(error) = spawn_thread("cmc-mux-read-in", move || {
        quiet_thread();
        let result = read_input_loop(&input_shared);
        mark_input_done(&input_shared.done, &input_shared.result, result);
    }) {
        shutdown_read(&shared);
        return Err(error);
    }
    wait_input_done(&shared.done, &shared.out);
    let stopped = shared.out.stopped();
    shutdown_read(&shared);
    if stopped {
        return Err(io::Error::new(io::ErrorKind::BrokenPipe, "output closed"));
    }
    take_input_result(&shared.result)
}
