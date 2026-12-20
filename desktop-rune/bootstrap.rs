// Compiled into the OpenCode Desktop binary. The private pipe leases the
// local bridge for exactly the lifetime of this GUI process.
use std::io::{self, BufRead, BufReader};
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};

fn start() -> io::Result<Child> {
    let exe = std::env::current_exe()?;
    let dist = exe.parent().unwrap();
    let root = dist.parent().unwrap();
    let node = std::path::PathBuf::from(std::env::var_os("USERPROFILE").ok_or_else(|| io::Error::other("USERPROFILE"))?)
        .join(r".codex\tools\local-console\runtime\node.exe");
    let mut cmd = Command::new(node);
    cmd.arg(root.join("opencode.mjs"));
    for key in ["--harness", "--thread"] {
        if let Some(value) = std::env::args_os().skip_while(|a| a != key).nth(1) {
            cmd.arg(key).arg(value);
        }
    }
    let mut child = cmd.creation_flags(0x08000000) // CREATE_NO_WINDOW
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn()?;
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut line)?;
    let mut parts = line.trim_end().split('\t');
    let url = parts.next().unwrap_or("");
    let password = parts.next().unwrap_or("");
    let harness = parts.next().unwrap_or("");
    if !url.starts_with("http://127.0.0.1:") || password.is_empty() ||
        harness.is_empty() || !harness.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err(io::Error::other(if url == "error" { password.to_string() } else { "请检查本地 CMC 网关和 OpenCode 服务。".to_string() }));
    }
    // No worker thread has started before run_native.
    unsafe {
        std::env::set_var("OPENCODE_SERVER_URL", url);
        std::env::set_var("OPENCODE_SERVER_PASSWORD", password);
        std::env::set_var("RUNE_DIRS_ROOT", dist.join("profile").join(harness).join("desktop"));
        std::env::set_var("CMC_PLUGIN_DIR", root.join("plugins"));
        if let Some(session) = parts.next() {
            std::env::set_var("CMC_INITIAL_SESSION", session);
        }
    }
    Ok(child)
}

pub fn connect() -> Child {
    start().unwrap_or_else(|error| {
        #[link(name = "user32")]
        unsafe extern "system" {
            fn MessageBoxW(hwnd: usize, message: *const u16, title: *const u16, flags: u32) -> i32;
        }
        let message: Vec<_> = format!("OpenCode 启动失败\n{error}\0").encode_utf16().collect();
        let title: Vec<_> = "OpenCode\0".encode_utf16().collect();
        unsafe { MessageBoxW(0, message.as_ptr(), title.as_ptr(), 0x10); }
        std::process::exit(1)
    })
}
