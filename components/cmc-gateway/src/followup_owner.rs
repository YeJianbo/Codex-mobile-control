//! A gateway can briefly overlap its replacement. Identify the sending
//! gateway, not cmc-write, which may idle out during a long host request.
use serde_json::{json, Value};

#[cfg(windows)]
fn started(pid: u32) -> Option<String> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME},
        System::Threading::{
            GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        },
    };
    // SAFETY: the handle is used only for queries and is closed on every
    // successful open. Output arguments point to separate local storage.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let zero = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
        let mut code = 0;
        let alive = GetExitCodeProcess(handle, &mut code) != 0
            && code == 259
            && GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0;
        CloseHandle(handle);
        alive.then(|| {
            format!(
                "{:08x}{:08x}",
                created.dwHighDateTime, created.dwLowDateTime
            )
        })
    }
}

#[cfg(target_os = "linux")]
fn started(pid: u32) -> Option<String> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let fields = stat.rsplit_once(')')?.1.split_whitespace();
    if fields.clone().next()? == "Z" {
        return None;
    }
    let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    Some(format!("{}:{}", boot.trim(), fields.skip(19).next()?))
}

#[cfg(all(unix, not(target_os = "linux")))]
fn started(pid: u32) -> Option<String> {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let pid = i32::try_from(pid).ok()?;
    // POSIX signal zero checks existence without delivering a signal.
    (pid > 0 && unsafe { kill(pid, 0) } == 0).then(|| pid.to_string())
}

pub fn owner(pid: &Value) -> Option<Value> {
    let id = u32::try_from(pid.as_u64()?).ok()?;
    Some(json!({"pid":id,"start":started(id)?}))
}

pub fn project(mut row: Value) -> Value {
    if let Some(token) = row
        .as_object_mut()
        .and_then(|obj| obj.remove("_queueOwner"))
    {
        if row["status"] == "sending" && owner(&token["pid"]).as_ref() == Some(&token) {
            row["_queueLive"] = Value::Bool(true);
        }
    }
    row
}
