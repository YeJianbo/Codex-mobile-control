// Private stdio multiplexer shared by the cmc-read and cmc-write binaries.
// Wire format (one line per frame):
//   node -> rust:  <channel>\t+\t{"lane":...,"args":[]}
//                  <channel>\t=\t<original ndjson line>
//                  <channel>\t-\t
//   rust -> node:  <channel>\t=\t<original response line>
//                  <channel>\t-\t<fixed reason>
use std::io::{self, Write};
use std::panic;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex, Once};
use std::thread;
use std::time::Duration;

pub(super) const REASON_OVERLOADED: &str = "overloaded";
pub(super) const REASON_FAILED: &str = "failed";
pub(super) const REASON_PANIC: &str = "panic";
pub(super) const REASON_STOPPED: &str = "stopped";
pub(super) const REASON_INVALID: &str = "invalid";

static HOOK_ONCE: Once = Once::new();
std::thread_local! {
    static QUIET_PANIC: std::cell::Cell<bool> = std::cell::Cell::new(false);
}

pub(super) fn note_fixed(reason: &str) {
    let _ = writeln!(io::stderr(), "cmc-mux: {reason}");
}

pub(super) fn install_panic_hook() {
    HOOK_ONCE.call_once(|| {
        let previous = panic::take_hook();
        panic::set_hook(Box::new(move |info| {
            if QUIET_PANIC.with(|quiet| quiet.get()) {
                let _ = writeln!(io::stderr(), "cmc:panic");
            } else {
                previous(info);
            }
        }));
    });
}

pub(super) fn quiet_thread() {
    QUIET_PANIC.with(|quiet| quiet.set(true));
}

fn closed_io() -> io::Error {
    io::Error::new(io::ErrorKind::BrokenPipe, "channel closed")
}

// stdout is locked only to write and flush one already-assembled line.
pub(super) struct Output {
    out: Mutex<Box<dyn Write + Send>>,
    stopped: AtomicBool,
}

impl Output {
    pub(super) fn new() -> Self {
        Self::with_writer(Box::new(io::stdout()))
    }

    pub(super) fn with_writer(out: Box<dyn Write + Send>) -> Self {
        Self {
            out: Mutex::new(out),
            stopped: AtomicBool::new(false),
        }
    }

    pub(super) fn stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }

    pub(super) fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
    }

    fn send(&self, channel: u64, command: u8, payload: &[u8]) -> io::Result<()> {
        if self.stopped() {
            return Err(closed_io());
        }
        let mut line = channel.to_string().into_bytes();
        line.reserve(payload.len() + 3);
        line.push(b'\t');
        line.push(command);
        line.push(b'\t');
        line.extend_from_slice(payload);
        line.push(b'\n');

        let mut out = self.out.lock().unwrap_or_else(|e| e.into_inner());
        if self.stopped() {
            return Err(closed_io());
        }
        let result = out.write_all(&line).and_then(|_| out.flush());
        drop(out);
        if result.is_err() {
            if !self.stopped.swap(true, Ordering::AcqRel) {
                note_fixed("output closed");
            }
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "output closed"));
        }
        Ok(())
    }

    pub(super) fn line(&self, channel: u64, payload: &[u8]) -> io::Result<()> {
        self.send(channel, b'=', payload)
    }

    pub(super) fn terminal(&self, channel: u64, reason: &'static str) -> io::Result<()> {
        self.send(channel, b'-', reason.as_bytes())
    }
}

pub(super) struct Frame<'a> {
    pub(super) channel: u64,
    pub(super) command: u8,
    pub(super) payload: &'a str,
}

pub(super) fn parse_frame(line: &str) -> Option<Frame<'_>> {
    let mut parts = line.splitn(3, '\t');
    let channel = parts.next()?.parse::<u64>().ok()?;
    let command = parts.next()?.as_bytes();
    if command.len() != 1 || !matches!(command[0], b'+' | b'=' | b'-') {
        return None;
    }
    Some(Frame {
        channel,
        command: command[0],
        payload: parts.next().unwrap_or(""),
    })
}

pub(super) fn trim_line_end(buffer: &mut Vec<u8>) {
    while matches!(buffer.last(), Some(b'\n') | Some(b'\r')) {
        buffer.pop();
    }
}

// Turns handle output writes into complete, prefixed lines without holding
// any output lock while the handler runs.
pub(super) struct RequestLineWriter<'a> {
    out: &'a Output,
    channel: u64,
    closed: &'a AtomicBool,
    buffer: Vec<u8>,
}

impl<'a> RequestLineWriter<'a> {
    pub(super) fn new(out: &'a Output, channel: u64, closed: &'a AtomicBool) -> Self {
        Self {
            out,
            channel,
            closed,
            buffer: Vec::new(),
        }
    }

    fn emit(&mut self) -> io::Result<()> {
        if self.closed.load(Ordering::Acquire) || self.out.stopped() {
            self.buffer.clear();
            return Err(closed_io());
        }
        if self.buffer.last() == Some(&b'\r') {
            self.buffer.pop();
        }
        let result = self.out.line(self.channel, &self.buffer);
        self.buffer.clear();
        result
    }

    pub(super) fn finish(mut self) -> io::Result<()> {
        if self.buffer.is_empty() {
            return Ok(());
        }
        self.emit()
    }
}

impl Write for RequestLineWriter<'_> {
    fn write(&mut self, mut data: &[u8]) -> io::Result<usize> {
        if self.closed.load(Ordering::Acquire) || self.out.stopped() {
            return Err(closed_io());
        }
        let total = data.len();
        while let Some(position) = data.iter().position(|&byte| byte == b'\n') {
            self.buffer.extend_from_slice(&data[..position]);
            self.emit()?;
            data = &data[position + 1..];
        }
        if !data.is_empty() {
            self.buffer.extend_from_slice(data);
        }
        Ok(total)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) fn spawn_thread(name: &str, run: impl FnOnce() + Send + 'static) -> io::Result<()> {
    thread::Builder::new()
        .name(name.to_owned())
        .spawn(run)
        .map(|_| ())
}

pub(super) fn mark_input_done(
    done: &(Mutex<bool>, Condvar),
    result: &Mutex<Option<io::Result<()>>>,
    value: io::Result<()>,
) {
    *result.lock().unwrap_or_else(|e| e.into_inner()) = Some(value);
    *done.0.lock().unwrap_or_else(|e| e.into_inner()) = true;
    done.1.notify_all();
}

pub(super) fn wait_input_done(done: &(Mutex<bool>, Condvar), out: &Output) {
    let mut finished = done.0.lock().unwrap_or_else(|e| e.into_inner());
    while !*finished && !out.stopped() {
        let (guard, _) = done
            .1
            .wait_timeout(finished, Duration::from_millis(25))
            .unwrap_or_else(|e| e.into_inner());
        finished = guard;
    }
}

pub(super) fn take_input_result(result: &Mutex<Option<io::Result<()>>>) -> io::Result<()> {
    result
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
        .unwrap_or(Ok(()))
}
