//! `cmc-core selftest`: read-only local diagnostics.
//!
//! - Inspects the real install layout: app home (`~/.codex-mobile-control`,
//!   or `$CODEX_MOBILE_CONTROL_HOME`) for AgentHost/CodexHost metadata files
//!   (`agent-host[-scope].json`, fields: port/token/pid/version/...), and
//!   the gateway install dir (`~/.codex/tools/local-console/gateway`).
//! - For each metadata file, TCP-connects to its declared port on a
//!   loopback address only (anything else is rejected without connecting).
//!   Statuses: `connectable`, `stopped` (configured but unreachable),
//!   `invalid_metadata`, `rejected_non_loopback`. Files that do not exist
//!   are simply absent from the list (`not_configured` overall when none
//!   are found). Tokens are never printed (only `tokenPresent`).
//! - Probes the installed cross-harness MCP server
//!   (`plugins/cross-harness-subagents/server.mjs`) over stdio with a real
//!   MCP `initialize` + `tools/list` handshake using the existing Node
//!   runtime. No tool is invoked, so no model/gateway request is sent.
//!   The child is always killed and reaped, including on timeout.
//! - Nothing is started or written: no host is force-launched, no config
//!   is touched. When offline or no host is running, the JSON only
//!   reflects that state.
//!
//! Isolation for reproduction: `--home`, `--gateway-dir`, `--mcp-server`,
//! `--node`, `--timeout-ms`, `--connect-timeout-ms`.

use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const KEY_TOOLS: &[&str] = &[
    "cross_harness_models",
    "cross_harness_start",
    "cross_harness_batch_start",
    "cross_harness_status",
    "cross_harness_wait",
    "cross_harness_list",
    "cross_harness_peer_send",
    "cross_harness_peer_history",
    "discover_agents",
    "read_handoff",
];
const CORE_SCOPES: &[&str] = &["", "codex", "subagents"];
const LOOPBACK_HOSTS: &[&str] = &["127.0.0.1", "::1", "localhost"];
const USAGE: &str = "usage: cmc-core selftest [--home <dir>] [--gateway-dir <dir>] \
    [--mcp-server <path>] [--node <path>] [--timeout-ms <n>] [--connect-timeout-ms <n>]";

#[derive(Default)]
struct Opts {
    home: Option<PathBuf>,
    gateway_dir: Option<PathBuf>,
    mcp_server: Option<PathBuf>,
    node: Option<PathBuf>,
    timeout_ms: u64,
    connect_timeout_ms: u64,
}

fn parse_args(rest: &[String]) -> Result<Opts, String> {
    let mut opts = Opts {
        timeout_ms: 10_000,
        connect_timeout_ms: 700,
        ..Default::default()
    };
    let mut i = 0;
    while i < rest.len() {
        let flag = rest[i].as_str();
        let value = |i: &mut usize| -> Result<String, String> {
            *i += 1;
            rest.get(*i).cloned().ok_or_else(|| USAGE.to_string())
        };
        match flag {
            "--home" => opts.home = Some(PathBuf::from(value(&mut i)?)),
            "--gateway-dir" => opts.gateway_dir = Some(PathBuf::from(value(&mut i)?)),
            "--mcp-server" => opts.mcp_server = Some(PathBuf::from(value(&mut i)?)),
            "--node" => opts.node = Some(PathBuf::from(value(&mut i)?)),
            "--timeout-ms" => {
                opts.timeout_ms = value(&mut i)?.parse().map_err(|_| USAGE.to_string())?;
            }
            "--connect-timeout-ms" => {
                opts.connect_timeout_ms =
                    value(&mut i)?.parse().map_err(|_| USAGE.to_string())?;
            }
            _ => return Err(USAGE.to_string()),
        }
        i += 1;
    }
    if opts.timeout_ms == 0 || opts.connect_timeout_ms == 0 {
        return Err(USAGE.to_string());
    }
    Ok(opts)
}

fn user_home() -> PathBuf {
    if let Some(p) = std::env::var_os("USERPROFILE") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    if let Some(p) = std::env::var_os("HOME") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    std::env::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

fn resolve_home(opts: &Opts) -> PathBuf {
    if let Some(p) = &opts.home {
        return p.clone();
    }
    if let Some(p) = std::env::var_os("CODEX_MOBILE_CONTROL_HOME") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    user_home().join(".codex-mobile-control")
}

fn resolve_gateway_dir(opts: &Opts) -> PathBuf {
    opts.gateway_dir
        .clone()
        .unwrap_or_else(|| user_home().join(".codex").join("tools").join("local-console").join("gateway"))
}

fn resolve_node(explicit: &Option<PathBuf>, gateway_dir: &Path) -> String {
    if let Some(p) = explicit {
        return p.display().to_string();
    }
    if let Some(parent) = gateway_dir.parent() {
        let sibling = parent.join("runtime").join("node.exe");
        if sibling.is_file() {
            return sibling.display().to_string();
        }
    }
    "node".to_string()
}

fn host_report(file_name: &str, home: &Path, connect_timeout: Duration) -> Value {
    let stem = file_name.strip_suffix(".json").unwrap_or(file_name);
    let scope = stem
        .strip_prefix("agent-host")
        .map(|s| s.strip_prefix('-').unwrap_or(s))
        .unwrap_or("");
    let core = CORE_SCOPES.contains(&scope);
    let mut out = json!({
        "file": file_name,
        "scope": scope,
        "core": core,
        "status": "invalid_metadata",
        "port": Value::Null,
        "pid": Value::Null,
        "version": Value::Null,
        "tokenPresent": false,
    });
    let text = match fs::read_to_string(home.join(file_name)) {
        Ok(t) => t,
        Err(e) => {
            out["reason"] = json!(format!("read failed: {e}"));
            return out;
        }
    };
    let root: Value = match serde_json::from_str(&text) {
        Ok(v @ Value::Object(_)) => v,
        _ => {
            out["reason"] = json!("not a JSON object");
            return out;
        }
    };
    out["tokenPresent"] = json!(
        root.get("token").and_then(Value::as_str).is_some_and(|t| !t.is_empty())
    );
    out["pid"] = root.get("pid").and_then(Value::as_u64).map_or(Value::Null, |n| json!(n));
    out["version"] = root
        .get("version")
        .and_then(Value::as_str)
        .map_or(Value::Null, |s| json!(s));

    let port = match root.get("port").and_then(Value::as_u64) {
        Some(p @ 1..=65535) => p,
        _ => {
            out["reason"] = json!("missing or invalid port");
            return out;
        }
    };
    out["port"] = json!(port);

    // Metadata normally carries no host (loopback by definition). If one
    // is declared, only loopback is ever contacted.
    let host_decl = match root.get("host") {
        None | Some(Value::Null) => "127.0.0.1",
        Some(Value::String(s)) => s.as_str(),
        Some(_) => {
            out["reason"] = json!("host field is not a string");
            return out;
        }
    };
    if !LOOPBACK_HOSTS.contains(&host_decl) {
        out["status"] = json!("rejected_non_loopback");
        out["reason"] = json!(format!("refusing non-loopback host {host_decl}"));
        return out;
    }
    let ip: IpAddr = match host_decl {
        "::1" => "::1".parse().unwrap(),
        _ => "127.0.0.1".parse().unwrap(),
    };
    let reachable = TcpStream::connect_timeout(
        &SocketAddr::new(ip, port as u16),
        connect_timeout,
    )
    .is_ok();
    out["status"] = json!(if reachable { "connectable" } else { "stopped" });
    out
}

fn scan_hosts(home: &Path, connect_timeout: Duration) -> Vec<Value> {
    let mut names: Vec<String> = match fs::read_dir(home) {
        Ok(entries) => entries
            .flatten()
            .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| {
                n.starts_with("agent-host") && n.ends_with(".json") && !n.contains(".bak")
            })
            .collect(),
        Err(_) => Vec::new(),
    };
    names.sort();
    names
        .iter()
        .map(|n| host_report(n, home, connect_timeout))
        .collect()
}

fn kill_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

enum McpFail {
    Timeout,
    Exited,
    Protocol(String),
}

fn recv_response(
    rx: &mpsc::Receiver<String>,
    want_id: u64,
    deadline: Instant,
) -> Result<Value, McpFail> {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(McpFail::Timeout);
        }
        match rx.recv_timeout(remaining) {
            Ok(line) => {
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if value.get("id").and_then(Value::as_u64) != Some(want_id) {
                    continue;
                }
                if let Some(error) = value.get("error") {
                    let message = error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("MCP error response")
                        .chars()
                        .take(200)
                        .collect::<String>();
                    return Err(McpFail::Protocol(message));
                }
                return Ok(value);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => return Err(McpFail::Timeout),
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err(McpFail::Exited),
        }
    }
}

fn mcp_probe(node: &str, server: &Path, home: &Path, timeout: Duration) -> Value {
    let mut out = json!({
        "status": "error",
        "server": server.display().to_string(),
        "node": node,
        "serverInfo": Value::Null,
        "protocolVersion": Value::Null,
        "tools": [],
        "keyToolsPresent": false,
        "missingKeyTools": KEY_TOOLS,
    });
    if !server.is_file() {
        out["status"] = json!("not_found");
        return out;
    }
    let mut child = match Command::new(node)
        .arg(server)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env("CODEX_MOBILE_CONTROL_HOME", home)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            out["status"] = json!(if e.kind() == std::io::ErrorKind::NotFound {
                "node_not_found"
            } else {
                "error"
            });
            out["error"] = json!(format!("{e}"));
            return out;
        }
    };
    let mut stdin = child.stdin.take().expect("stdin piped");
    let stdout = child.stdout.take().expect("stdout piped");
    let (tx, rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if tx.send(line.clone()).is_err() {
                        break;
                    }
                }
            }
        }
    });

    let deadline = Instant::now() + timeout;
    let result: Result<(String, String, Vec<String>), McpFail> = (|| {
        let init = json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "cmc-core-selftest", "version": "0.1.0"}
            }
        });
        let mut send = |msg: &Value| -> Result<(), McpFail> {
            writeln!(stdin, "{msg}").map_err(|e| McpFail::Protocol(format!("write failed: {e}")))?;
            stdin.flush().map_err(|e| McpFail::Protocol(format!("write failed: {e}")))?;
            Ok(())
        };
        send(&init)?;
        let init_resp = recv_response(&rx, 1, deadline)?;
        let result = init_resp.get("result").cloned().unwrap_or(Value::Null);
        let server_name = result
            .pointer("/serverInfo/name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let server_version = result
            .pointer("/serverInfo/version")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let protocol = result
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        send(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))?;
        send(&json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}))?;
        let tools_resp = recv_response(&rx, 2, deadline)?;
        let tools = tools_resp
            .pointer("/result/tools")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|t| t.get("name").and_then(Value::as_str).map(str::to_string))
                    .collect::<Vec<String>>()
            })
            .unwrap_or_default();
        Ok((format!("{server_name}@{server_version}"), protocol, tools))
    })();

    drop(stdin);
    kill_child(&mut child);

    match result {
        Ok((server_info, protocol, tools)) => {
            let missing: Vec<&str> = KEY_TOOLS
                .iter()
                .filter(|k| !tools.iter().any(|t| t == *k))
                .copied()
                .collect();
            out["serverInfo"] = json!(server_info);
            out["protocolVersion"] = json!(protocol);
            out["tools"] = json!(tools);
            out["missingKeyTools"] = json!(missing);
            out["keyToolsPresent"] = json!(out["missingKeyTools"].as_array().is_some_and(|a| a.is_empty()));
            out["status"] = json!(if out["keyToolsPresent"].as_bool().unwrap_or(false) {
                "ok"
            } else {
                "missing_tools"
            });
        }
        Err(McpFail::Timeout) => out["status"] = json!("timeout"),
        Err(McpFail::Exited) => out["status"] = json!("server_exited"),
        Err(McpFail::Protocol(message)) => {
            out["status"] = json!("protocol_error");
            out["error"] = json!(message);
        }
    }
    out
}

pub fn main(args: &[String]) -> Result<u8, String> {
    if args.first().map(String::as_str) != Some("selftest") {
        return Err(USAGE.to_string());
    }
    let opts = parse_args(&args[1..])?;
    let home = resolve_home(&opts);
    let gateway_dir = resolve_gateway_dir(&opts);
    let mcp_server = opts.mcp_server.clone().unwrap_or_else(|| {
        gateway_dir
            .join("plugins")
            .join("cross-harness-subagents")
            .join("server.mjs")
    });
    let node = resolve_node(&opts.node, &gateway_dir);

    let hosts = scan_hosts(
        &home,
        Duration::from_millis(opts.connect_timeout_ms),
    );
    let mcp = mcp_probe(
        &node,
        &mcp_server,
        &home,
        Duration::from_millis(opts.timeout_ms),
    );

    fn status_of(h: &Value) -> &str {
        h.get("status").and_then(Value::as_str).unwrap_or("")
    }
    let any_connectable = hosts.iter().any(|h| status_of(h) == "connectable");
    let any_bad = hosts
        .iter()
        .any(|h| matches!(status_of(h), "invalid_metadata" | "rejected_non_loopback"));
    let core_bad = hosts.iter().any(|h| {
        h.get("core").and_then(Value::as_bool).unwrap_or(false) && status_of(h) != "connectable"
    });
    let ok = mcp.get("status").and_then(Value::as_str) == Some("ok")
        && any_connectable
        && !any_bad
        && !core_bad;

    let out = json!({
        "command": "selftest",
        "ok": ok,
        "home": home.display().to_string(),
        "homeExists": home.is_dir(),
        "gatewayDir": gateway_dir.display().to_string(),
        "gatewayExists": gateway_dir.is_dir(),
        "hosts": hosts,
        "mcp": mcp,
    });
    println!("{out}");
    Ok(if ok { 0 } else { 1 })
}
