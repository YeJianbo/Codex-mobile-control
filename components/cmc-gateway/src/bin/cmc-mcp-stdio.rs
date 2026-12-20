//! Serve static MCP discovery without V8. A connection owns at most one
//! dynamic SDK. Only a completed handshake can be replayed, never a call.
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::io::{self, BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

const IDLE: Duration = Duration::from_secs(120);

struct Activity {
    pending: HashSet<Value>,
    reusable: bool,
    last_reply: Instant,
}

enum Event {
    Input(io::Result<String>),
    Exited(Arc<Mutex<Activity>>),
}

struct Worker {
    child: Child,
    input: ChildStdin,
    output: std::thread::JoinHandle<io::Result<()>>,
    activity: Arc<Mutex<Activity>>,
}

impl Worker {
    fn start(
        command: &mut Command,
        init: &str,
        initialized: &str,
        events: mpsc::SyncSender<Event>,
    ) -> io::Result<Self> {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let mut input = child.stdin.take().unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap());
        if !init.is_empty() {
            input.write_all(init.as_bytes())?;
            let mut reply = String::new();
            output.read_line(&mut reply)?;
            let ack: Value = serde_json::from_str(&reply)?;
            let hello: Value = serde_json::from_str(init)?;
            if ack["id"] != hello["id"]
                || ack["result"]["protocolVersion"] != hello["params"]["protocolVersion"]
            {
                return Err(io::Error::other("MCP worker handshake failed"));
            }
            input.write_all(initialized.as_bytes())?;
        }
        let activity = Arc::new(Mutex::new(Activity {
            pending: HashSet::new(),
            reusable: !initialized.is_empty(),
            last_reply: Instant::now(),
        }));
        let replies = activity.clone();
        let output = std::thread::spawn(move || {
            let mut drain = || -> io::Result<()> {
                let mut line = String::new();
                while output.read_line(&mut line)? != 0 {
                    // Keep the original wire bytes. Mark delivery only after the
                    // whole reply has reached the parent's stdout.
                    io::stdout().lock().write_all(line.as_bytes())?;
                    let mut state = replies.lock().unwrap();
                    if state.reusable {
                        match serde_json::from_str::<Value>(&line) {
                            Ok(msg)
                                if msg["jsonrpc"] == "2.0"
                                    && msg.get("method").is_none()
                                    && (msg.get("result").is_some()
                                        || msg.get("error").is_some())
                                    && state.pending.remove(&msg["id"]) =>
                            {
                                state.last_reply = Instant::now()
                            }
                            // Reverse requests, notifications and unfamiliar frames
                            // can carry connection state. Leave this SDK attached.
                            _ => state.reusable = false,
                        }
                    }
                    line.clear();
                }
                Ok(())
            };
            let result = drain();
            // A full channel already wakes the owner. Never block a graceful join.
            let _ = events.try_send(Event::Exited(replies));
            result
        });
        Ok(Self {
            child,
            input,
            output,
            activity,
        })
    }

    fn send(&mut self, line: &str, request: Option<&Value>) -> io::Result<()> {
        {
            let mut state = self.activity.lock().unwrap();
            if state.reusable {
                let id = request
                    .filter(|m| m["jsonrpc"] == "2.0" && m["method"] == "tools/call")
                    .map(|m| &m["id"])
                    .filter(|id| id.is_i64() || id.is_string());
                if !id.is_some_and(|id| state.pending.insert(id.clone())) {
                    state.reusable = false;
                }
            }
        }
        // Do not hold activity across a pipe write; waits and cancellations
        // travel independently of the SDK's output reader.
        self.input.write_all(line.as_bytes())
    }

    fn timeout(&self) -> Duration {
        let state = self.activity.lock().unwrap();
        if state.reusable && state.pending.is_empty() {
            IDLE.saturating_sub(state.last_reply.elapsed())
        } else {
            IDLE
        }
    }

    fn finish(mut self) -> io::Result<()> {
        drop(self.input);
        let drained = self
            .output
            .join()
            .map_err(|_| io::Error::other("MCP reader stopped"))?;
        let status = self.child.wait()?;
        drained?;
        if !status.success() {
            return Err(io::Error::other("MCP worker exited unsuccessfully"));
        }
        Ok(())
    }
}

fn serve_static(
    msg: &Value,
    line: &str,
    catalog: &HashMap<String, String>,
    init: &mut String,
    initialized: &mut String,
) -> io::Result<bool> {
    let method = msg["method"].as_str().unwrap_or("");
    if msg["jsonrpc"] != "2.0" {
        return Ok(false);
    }
    if method == "notifications/initialized"
        && msg.get("id").is_none()
        && !init.is_empty()
        && initialized.is_empty()
    {
        *initialized = line.to_owned();
        return Ok(true);
    }
    let id = &msg["id"];
    if !id.is_string() && !id.is_i64() {
        return Ok(false);
    }
    // Codex probes discovery before initialize. Only mirror an SDK
    // method-not-found response; a future implementation goes to the SDK.
    if method == "server/discover" && init.is_empty() {
        if let Some(error) = catalog.get(method) {
            writeln!(
                io::stdout().lock(),
                r#"{{"jsonrpc":"2.0","id":{id},"error":{error}}}"#
            )?;
            return Ok(true);
        }
    }
    let params = &msg["params"];
    let answer = match method {
        "initialize"
            if init.is_empty()
                && params["clientInfo"]["name"].is_string()
                && params["clientInfo"]["version"].is_string()
                && params["capabilities"].is_object() =>
        {
            let version = params["protocolVersion"].as_str().unwrap_or("");
            let value = catalog.get(&format!("initialize/{version}"));
            if value.is_some() {
                *init = line.to_owned();
            }
            value
        }
        "tools/list" | "resources/list" | "resources/templates/list" | "ping"
            if !initialized.is_empty()
                && (msg.get("params").is_none()
                    || params
                        .as_object()
                        .is_some_and(|p| p.keys().all(|k| k == "_meta"))) =>
        {
            catalog.get(method)
        }
        _ => None,
    };
    let Some(result) = answer else {
        return Ok(false);
    };
    // Keep the SDK's original field order, including the tool schema.
    writeln!(
        io::stdout().lock(),
        r#"{{"jsonrpc":"2.0","id":{id},"result":{result}}}"#
    )?;
    Ok(true)
}

fn main() -> io::Result<()> {
    let exe = std::env::current_exe()?;
    let mut args = std::env::args_os().skip(1);
    let node = args
        .next()
        .ok_or_else(|| io::Error::other("missing Node path"))?;
    let mut command = Command::new(node);
    // The installed desktop plugin pins a bundle beside the binary. Gateway
    // sessions use the deployed script, with a separate AGY tool surface.
    let flags = args.collect::<Vec<_>>();
    let file = match flags.as_slice() {
        [] => {
            command.arg(exe.with_file_name("server.mjs"));
            exe.with_file_name("catalog.json")
        }
        [mode, rest @ ..] if mode == "--gateway" => {
            let root = exe
                .ancestors()
                .nth(3)
                .ok_or_else(|| io::Error::other("missing gateway root"))?;
            command.arg(root.join("scripts/cross-harness-mcp.mjs"));
            match rest {
                [] => exe.with_file_name("mcp-catalog.json"),
                [flag] if flag == "--agy-plugin" => {
                    command.arg(flag);
                    exe.with_file_name("mcp-agy-catalog.json")
                }
                _ => return Err(io::Error::other("unknown gateway MCP mode")),
            }
        }
        _ => return Err(io::Error::other("unknown MCP mode")),
    };
    let catalog: HashMap<String, String> = serde_json::from_slice(&std::fs::read(file)?)?;
    let mut init = String::new();
    let mut initialized = String::new();
    let mut worker: Option<Worker> = None;
    let (tx, rx) = mpsc::sync_channel(2);
    let client = tx.clone();
    std::thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        loop {
            let mut line = String::new();
            let frame = stdin.read_line(&mut line).map(|_| line);
            let done = !matches!(&frame, Ok(s) if !s.is_empty());
            if client.send(Event::Input(frame)).is_err() || done {
                break;
            }
        }
    });
    loop {
        let event = match &worker {
            None => rx
                .recv()
                .map_err(|_| io::Error::other("MCP input stopped"))?,
            Some(sdk) => {
                if sdk.output.is_finished() {
                    worker.take().unwrap().finish()?;
                    return Err(io::Error::other("MCP worker closed unexpectedly"));
                }
                let timeout = sdk.timeout();
                if timeout.is_zero() {
                    worker.take().unwrap().finish()?;
                    continue;
                }
                match rx.recv_timeout(timeout) {
                    Ok(event) => event,
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(_) => return Err(io::Error::other("MCP input stopped")),
                }
            }
        };
        let line = match event {
            Event::Input(line) => line?,
            Event::Exited(source) => {
                if worker
                    .as_ref()
                    .is_some_and(|sdk| Arc::ptr_eq(&source, &sdk.activity))
                {
                    worker.take().unwrap().finish()?;
                    return Err(io::Error::other("MCP worker closed unexpectedly"));
                }
                continue;
            }
        };
        if line.is_empty() {
            return worker.map_or(Ok(()), Worker::finish);
        }
        if let Some(sdk) = worker.as_mut() {
            if !sdk.activity.lock().unwrap().reusable {
                sdk.send(&line, None)?;
                continue;
            }
        }
        let msg = serde_json::from_str::<Value>(&line).ok();
        if let Some(request) = &msg {
            if serve_static(request, &line, &catalog, &mut init, &mut initialized)? {
                continue;
            }
        }
        if worker.is_none() {
            worker = Some(Worker::start(
                &mut command,
                &init,
                &initialized,
                tx.clone(),
            )?);
        }
        worker.as_mut().unwrap().send(&line, msg.as_ref())?;
    }
}
