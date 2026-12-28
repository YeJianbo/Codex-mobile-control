use std::ffi::{OsStr, OsString};
use std::io::{self, Read};
use std::os::windows::{
    ffi::{OsStrExt, OsStringExt},
    io::AsRawHandle,
};
use std::path::PathBuf;
use std::ptr::{null, null_mut};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::windows::named_pipe::{NamedPipeClient, NamedPipeServer, ServerOptions};
use tokio::runtime::{Builder, Runtime};
use tokio::sync::Semaphore;
use tokio::time::timeout;
use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::{
    Authorization::{ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW},
    GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_OVERLAPPED, OPEN_EXISTING, SECURITY_IDENTIFICATION,
    SECURITY_SQOS_PRESENT,
};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;
use windows_sys::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::Shell::{FOLDERID_ProgramFiles, IsUserAnAdmin, SHGetKnownFolderPath};

use super::{device_proof, win};
use vncfree::Res;

pub(super) const BROKER_ARG: &str = "--cmc-admin-broker";
const TIMEOUT: Duration = Duration::from_millis(500);
const MAX_PROOF_SIZE: usize = 16_384;
// Read/write without FILE_CREATE_PIPE_INSTANCE, which shares FILE_APPEND_DATA's bit.
const OPERATOR_PIPE_ACCESS: u32 = 0x0012_019b;
static INPUT: OnceLock<Mutex<Option<Connection>>> = OnceLock::new();

struct Connection {
    runtime: Runtime,
    pipe: NamedPipeClient,
}

pub(super) fn start_control() {
    let input = INPUT.get_or_init(|| Mutex::new(None));
    std::thread::spawn(move || {
        let mut proof = Vec::new();
        let result = io::stdin()
            .lock()
            .take(MAX_PROOF_SIZE as u64 + 1)
            .read_to_end(&mut proof);
        if result.is_err() || proof.is_empty() || proof.len() > MAX_PROOF_SIZE {
            return;
        }
        match connect(&proof) {
            Ok(connection) => {
                let mut slot = input.lock().unwrap();
                win::release_all();
                *slot = Some(connection);
                eprintln!("[status] admin-active");
            }
            Err(error) => {
                eprintln!("[status] admin-unavailable");
                if super::debug() {
                    eprintln!("[debug] administrator input: {error}");
                }
            }
        }
    });
}

fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain(Some(0)).collect()
}

fn pipe_name() -> Res<String> {
    let mut session = 0;
    if unsafe { ProcessIdToSessionId(std::process::id(), &mut session) } == 0 || session == 0 {
        return Err("administrator input requires a Windows desktop session".into());
    }
    Ok(format!(r"\\.\pipe\CodexControl.RemoteDesktop.{session}"))
}

fn install_directory(sid: &str) -> Res<PathBuf> {
    let mut raw = null_mut();
    let result = unsafe { SHGetKnownFolderPath(&FOLDERID_ProgramFiles, 0, null_mut(), &mut raw) };
    if result < 0 || raw.is_null() {
        return Err("could not locate Program Files".into());
    }
    let folder = unsafe {
        let length = (0..).take_while(|&index| *raw.add(index) != 0).count();
        let folder = OsString::from_wide(std::slice::from_raw_parts(raw, length));
        CoTaskMemFree(raw.cast());
        folder
    };
    Ok(PathBuf::from(folder)
        .join("CodexControlRemoteDesktop")
        .join(sid))
}

fn operator_sid() -> Res<String> {
    let mut token = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error().into());
    }
    let mut size = 0;
    unsafe { GetTokenInformation(token, TokenUser, null_mut(), 0, &mut size) };
    let mut bytes = vec![0u8; size as usize];
    let success = unsafe {
        GetTokenInformation(token, TokenUser, bytes.as_mut_ptr().cast(), size, &mut size)
    };
    unsafe { CloseHandle(token) };
    if success == 0 {
        return Err(io::Error::last_os_error().into());
    }
    let user = unsafe { std::ptr::read_unaligned(bytes.as_ptr().cast::<TOKEN_USER>()) };
    let mut raw = null_mut();
    if unsafe { ConvertSidToStringSidW(user.User.Sid, &mut raw) } == 0 {
        return Err(io::Error::last_os_error().into());
    }
    let value = unsafe {
        let length = (0..).take_while(|&index| *raw.add(index) != 0).count();
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(raw, length));
        LocalFree(raw.cast());
        sid
    };
    Ok(value)
}
fn authentic_broker(pipe: &NamedPipeClient) -> Res<()> {
    let mut pid = 0;
    if unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut pid) } == 0 {
        return Err(io::Error::last_os_error().into());
    }
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return Err(io::Error::last_os_error().into());
    }
    let mut path = vec![0; 32768];
    let mut size = path.len() as u32;
    let success = unsafe { QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut size) };
    unsafe { CloseHandle(process) };
    let path = PathBuf::from(OsString::from_wide(&path[..size as usize]));
    let expected = install_directory(&operator_sid()?)?.join("vncfree-admin-input.exe");
    if success == 0
        || !path
            .to_string_lossy()
            .eq_ignore_ascii_case(&expected.to_string_lossy())
    {
        return Err("administrator input broker is not the installed program".into());
    }
    Ok(())
}

fn connect(proof: &[u8]) -> Res<Connection> {
    let runtime = Builder::new_current_thread()
        .enable_io()
        .enable_time()
        .build()?;
    let pipe = runtime.block_on(async {
        let name = wide(OsStr::new(&pipe_name()?));
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                OPERATOR_PIPE_ACCESS,
                0,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_IDENTIFICATION | SECURITY_SQOS_PRESENT,
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error().into());
        }
        let mut pipe = unsafe { NamedPipeClient::from_raw_handle(handle)? };
        authentic_broker(&pipe)?;
        let accepted = timeout(TIMEOUT, async {
            pipe.write_u32(proof.len() as u32).await?;
            pipe.write_all(proof).await?;
            pipe.read_u8().await
        })
        .await??;
        if accepted != 1 {
            return Err("administrator input was not admitted for this device".into());
        }
        Ok::<_, Box<dyn std::error::Error>>(pipe)
    })?;
    Ok(Connection { runtime, pipe })
}

fn open_pipe(name: &str, sid: &str, first: bool) -> Res<NamedPipeServer> {
    let sddl = wide(OsStr::new(&format!(
        "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x{OPERATOR_PIPE_ACCESS:08x};;;{sid})"
    )));
    let mut descriptor = null_mut();
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            1,
            &mut descriptor,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error().into());
    }
    let mut security = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    };
    let pipe = unsafe {
        ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(
                name,
                (&mut security as *mut SECURITY_ATTRIBUTES).cast(),
            )
    };
    unsafe { LocalFree(descriptor) };
    Ok(pipe?)
}

pub(super) fn run_broker(sid: &str) -> Res<()> {
    if unsafe { IsUserAnAdmin() } == 0
        || !sid.starts_with("S-1-")
        || !sid[4..]
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'-')
    {
        return Err("administrator input broker requires an elevated Windows account".into());
    }
    let directory = install_directory(sid)?;
    let devices: Vec<String> =
        serde_json::from_slice(&std::fs::read(directory.join("devices.json"))?)?;
    let devices = Arc::new(devices);
    let verifier = Arc::new(Mutex::new(device_proof::Verifier::default()));
    let input = Arc::new(tokio::sync::Mutex::new(()));
    let authenticating = Arc::new(Semaphore::new(8));
    let name = pipe_name()?;
    win::become_dpi_aware();
    Builder::new_current_thread()
        .enable_io()
        .enable_time()
        .build()?
        .block_on(async {
            let mut server = open_pipe(&name, sid, true)?;
            loop {
                server.connect().await?;
                let connected = std::mem::replace(&mut server, open_pipe(&name, sid, false)?);
                let Ok(attempt) = authenticating.clone().try_acquire_owned() else {
                    continue;
                };
                let devices = devices.clone();
                let verifier = verifier.clone();
                let input = input.clone();
                tokio::spawn(async move {
                    let mut pipe = connected;
                    let admitted = matches!(
                        timeout(TIMEOUT, authorize(&mut pipe, &devices, &verifier)).await,
                        Ok(Ok(true))
                    );
                    drop(attempt);
                    if !admitted {
                        let _ = pipe.write_u8(0).await;
                        return;
                    }
                    // The foreground desktop is a single input target. A single lease
                    // keeps disconnect cleanup from releasing another session's keys.
                    let Ok(_lease) = input.try_lock() else {
                        let _ = pipe.write_u8(0).await;
                        return;
                    };
                    if pipe.write_u8(1).await.is_ok() {
                        let _ = receive_input(&mut pipe).await;
                        win::release_all();
                    }
                });
            }
        })
}

async fn authorize(
    pipe: &mut NamedPipeServer,
    devices: &[String],
    verifier: &Mutex<device_proof::Verifier>,
) -> Res<bool> {
    let size = pipe.read_u32().await? as usize;
    if !(1..=MAX_PROOF_SIZE).contains(&size) {
        return Ok(false);
    }
    let mut payload = vec![0; size];
    pipe.read_exact(&mut payload).await?;
    let proof: serde_json::Value = serde_json::from_slice(&payload)?;
    let certificate = proof.get("certificate").and_then(serde_json::Value::as_str);
    let target = proof.get("target").and_then(serde_json::Value::as_str);
    if !certificate.is_some_and(|value| devices.iter().any(|device| device == value))
        || !target.is_some_and(|value| value.starts_with("/ws/desktop?"))
        || proof.get("method").and_then(serde_json::Value::as_str) != Some("GET")
    {
        return Ok(false);
    }
    let request: device_proof::Request = serde_json::from_value(proof)?;
    if request.proof_id != 0 {
        return Ok(false);
    }
    Ok(verifier.lock().unwrap().verify(request).is_some())
}

async fn receive_input(pipe: &mut NamedPipeServer) -> Res<()> {
    let mut packet = [0; 14];
    let mut mask = 0;
    while pipe.read_exact(&mut packet).await.is_ok() {
        let active = win::on_input_desktop();
        let mut blocked = !active;
        if packet[0] == 3 || !active {
            win::release_all();
            mask = 0;
        } else if packet[0] == 1 {
            let sym = u32::from_le_bytes(packet[2..6].try_into()?);
            win::inject_key_shifted(sym, packet[1] & 1 != 0, packet[1] & 2 != 0);
            blocked = win::input_blocked();
        } else if packet[0] == 2 {
            let x = u16::from_le_bytes(packet[2..4].try_into()?);
            let y = u16::from_le_bytes(packet[4..6].try_into()?);
            let ox = i32::from_le_bytes(packet[6..10].try_into()?);
            let oy = i32::from_le_bytes(packet[10..14].try_into()?);
            let moved = win::move_pointer(x, y, ox, oy);
            win::buttons(mask, packet[1], moved);
            mask = packet[1];
            blocked = !moved || win::input_blocked();
        } else {
            return Err("unknown administrator input event".into());
        }
        pipe.write_u8(u8::from(blocked)).await?;
    }
    Ok(())
}

fn send(packet: [u8; 14]) -> Option<bool> {
    let mut input = INPUT.get()?.lock().unwrap();
    let Connection { runtime, pipe } = input.as_mut()?;
    let result = runtime.block_on(async {
        timeout(TIMEOUT, async {
            pipe.write_all(&packet).await?;
            pipe.read_u8().await
        })
        .await
    });
    match result {
        Ok(Ok(blocked)) => Some(blocked != 0),
        _ => {
            *input = None;
            eprintln!("[status] admin-unavailable");
            Some(true)
        }
    }
}

pub(super) fn key(sym: u32, down: bool, shift: bool) -> Option<bool> {
    let mut packet = [0; 14];
    packet[0] = 1;
    packet[1] = u8::from(down) | (u8::from(shift) << 1);
    packet[2..6].copy_from_slice(&sym.to_le_bytes());
    send(packet)
}

pub(super) fn pointer(mask: u8, x: u16, y: u16, ox: i32, oy: i32) -> Option<bool> {
    let mut packet = [0; 14];
    packet[0] = 2;
    packet[1] = mask;
    packet[2..4].copy_from_slice(&x.to_le_bytes());
    packet[4..6].copy_from_slice(&y.to_le_bytes());
    packet[6..10].copy_from_slice(&ox.to_le_bytes());
    packet[10..14].copy_from_slice(&oy.to_le_bytes());
    send(packet)
}

pub(super) fn release() {
    let mut packet = [0; 14];
    packet[0] = 3;
    send(packet);
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use ring::{rand::SystemRandom, signature};
    use tokio::net::windows::named_pipe::ClientOptions;

    #[test]
    fn desktop_broker_accepts_only_pinned_fresh_desktop_proofs() -> Res<()> {
        let identity = rcgen::generate_simple_self_signed(vec!["localhost".into()])?;
        let certificate = STANDARD.encode(identity.cert.der());
        let random = SystemRandom::new();
        let key = signature::EcdsaKeyPair::from_pkcs8(
            &signature::ECDSA_P256_SHA256_ASN1_SIGNING,
            &identity.signing_key.serialize_der(),
            &random,
        )
        .map_err(|_| "test signing key was rejected")?;
        let time = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_millis()
            .to_string();
        let nonce = "cmc-proof-test-01";
        let target = "/ws/desktop?session=test";
        let message = format!("GET\n{target}\n{time}\n{nonce}");
        let signature = key
            .sign(&random, message.as_bytes())
            .map_err(|_| "test proof could not be signed")?;
        let proof = serde_json::json!({
            "proofId": 0, "certificate": certificate, "method": "GET", "target": target,
            "time": time, "nonce": nonce, "signature": STANDARD.encode(signature.as_ref()),
        });
        let verifier = Mutex::new(device_proof::Verifier::default());
        let base_name = format!(
            r"\\.\pipe\CodexControl.RemoteDesktop.test.{}",
            std::process::id()
        );
        Builder::new_current_thread()
            .enable_io()
            .enable_time()
            .build()?
            .block_on(async {
                for (index, (input, pins, expected)) in [
                    (proof.clone(), Vec::new(), false),
                    (
                        {
                            let mut wrong = proof.clone();
                            wrong["target"] = "/ws".into();
                            wrong
                        },
                        vec![certificate.clone()],
                        false,
                    ),
                    (proof.clone(), vec![certificate.clone()], true),
                    (proof, vec![certificate], false),
                ]
                .into_iter()
                .enumerate()
                {
                    // A test-only pipe carries public proofs without gaining access to
                    // the installed broker or sending input to the Windows desktop.
                    let name = format!("{base_name}.{index}");
                    let mut server = ServerOptions::new()
                        .first_pipe_instance(true)
                        .create(&name)
                        .map_err(|error| format!("test pipe {index} create: {error}"))?;
                    let mut client = ClientOptions::new()
                        .open(&name)
                        .map_err(|error| format!("test pipe {index} open: {error}"))?;
                    server.connect().await?;
                    let bytes = serde_json::to_vec(&input)?;
                    client.write_u32(bytes.len() as u32).await?;
                    client.write_all(&bytes).await?;
                    assert_eq!(authorize(&mut server, &pins, &verifier).await?, expected);
                }
                Ok(())
            })
    }
}
