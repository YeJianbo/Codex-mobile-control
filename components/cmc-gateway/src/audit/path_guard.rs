use rusqlite::{Connection, OpenFlags};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";

#[derive(Debug, Clone)]
pub struct ProtectedEntry {
    pub path: PathBuf,
    pub label: String,
    pub is_sqlite: bool,
}

/// 规范化路径（展开已存在部分的符号链接/junction/8.3 短名，缺失部分回溯父目录拼接）。
pub fn canonicalize_path(input: &Path) -> String {
    let abs = if input.is_absolute() {
        input.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(input)
    };
    let mut missing = Vec::new();
    let mut current = abs.as_path();
    while !current.exists() {
        if let Some(name) = current.file_name() {
            missing.push(name.to_os_string());
        }
        match current.parent() {
            Some(p) if p != current => current = p,
            _ => break,
        }
    }
    let mut base = fs::canonicalize(current).unwrap_or_else(|_| current.to_path_buf());
    for part in missing.into_iter().rev() {
        base.push(part);
    }
    let mut s = base.to_string_lossy().replace('\\', "/");
    if let Some(stripped) = s.strip_prefix("//?/") {
        s = stripped.to_string();
    }
    // 清理多余斜杠
    let mut norm = String::with_capacity(s.len());
    let mut prev_slash = false;
    for ch in s.chars() {
        if ch == '/' {
            if !prev_slash {
                norm.push('/');
            }
            prev_slash = true;
        } else {
            norm.push(ch);
            prev_slash = false;
        }
    }
    if cfg!(windows) {
        norm.to_ascii_lowercase()
    } else {
        norm
    }
}

pub fn sqlite_family_paths(db_path: &Path) -> Vec<PathBuf> {
    let base = db_path.to_string_lossy();
    vec![
        db_path.to_path_buf(),
        PathBuf::from(format!("{base}-wal")),
        PathBuf::from(format!("{base}-shm")),
        PathBuf::from(format!("{base}-journal")),
    ]
}

fn same_physical_file(a: &Path, b: &Path) -> bool {
    if !a.exists() || !b.exists() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(ma), Ok(mb)) = (fs::metadata(a), fs::metadata(b)) {
            if ma.ino() != 0 && ma.dev() == mb.dev() && ma.ino() == mb.ino() {
                return true;
            }
        }
    }
    #[cfg(windows)]
    {
        if let (Some(ia), Some(ib)) = (windows_file_id(a), windows_file_id(b)) {
            if ia == ib {
                return true;
            }
        }
    }
    canonicalize_path(a) == canonicalize_path(b)
}

#[cfg(windows)]
fn windows_file_id(path: &Path) -> Option<(u32, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let file = File::open(path).ok()?;
    let handle = file.as_raw_handle() as _;
    unsafe {
        let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
        let ok = GetFileInformationByHandle(handle, &mut info);
        if ok == 0 {
            return None;
        }
        let idx = ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64);
        if idx == 0 {
            None
        } else {
            Some((info.dwVolumeSerialNumber, idx))
        }
    }
}

pub fn is_same_file_target(a: &Path, b: &Path) -> bool {
    if canonicalize_path(a) == canonicalize_path(b) {
        return true;
    }
    same_physical_file(a, b)
}

pub fn assert_writable_target_safe(
    target: &Path,
    protected: &[ProtectedEntry],
    label: &str,
    is_sqlite: bool,
) -> Result<(), String> {
    let target_paths = if is_sqlite {
        sqlite_family_paths(target)
    } else {
        vec![target.to_path_buf()]
    };
    for entry in protected {
        let entry_paths = if entry.is_sqlite {
            sqlite_family_paths(&entry.path)
        } else {
            vec![entry.path.clone()]
        };
        for tc in &target_paths {
            for pc in &entry_paths {
                if is_same_file_target(tc, pc) {
                    return Err(format!(
                        "路径冲突保护：{} ({}) 与受保护文件 {} ({}) 指向同一路径或物理文件，已拒绝写入。",
                        label,
                        target.display(),
                        entry.label,
                        entry.path.display()
                    ));
                }
            }
        }
    }
    Ok(())
}

pub fn is_sqlite_file(path: &Path) -> Result<bool, String> {
    if !path.exists() {
        return Ok(false);
    }
    let meta = fs::metadata(path).map_err(|e| format!("读取文件信息失败 ({}): {e}", path.display()))?;
    if meta.is_dir() {
        return Err(format!("路径冲突保护：({}) 是目录，已拒绝写入。", path.display()));
    }
    if meta.len() < 16 {
        return Ok(false);
    }
    let mut f = File::open(path).map_err(|e| format!("打开文件失败 ({}): {e}", path.display()))?;
    let mut buf = [0u8; 16];
    let n = f.read(&mut buf).map_err(|e| format!("读取文件头失败 ({}): {e}", path.display()))?;
    Ok(n == 16 && &buf == SQLITE_MAGIC)
}

pub fn assert_safe_text_export_target(
    target: &Path,
    protected: &[ProtectedEntry],
    label: &str,
) -> Result<(), String> {
    assert_writable_target_safe(target, protected, label, false)?;
    if target.exists() {
        let meta = fs::metadata(target).map_err(|e| format!("读取目标信息失败: {e}"))?;
        if meta.is_dir() {
            return Err(format!("路径冲突保护：{} ({}) 是目录，已拒绝写入。", label, target.display()));
        }
        if is_sqlite_file(target)? {
            return Err(format!(
                "路径冲突保护：{} ({}) 指向已有 SQLite 数据库文件，已拒绝覆盖写入。",
                label,
                target.display()
            ));
        }
    }
    Ok(())
}

/// 打开或创建 audit.sqlite 前校验：已存在非空文件必须是仅含 audit_* / sqlite_* 表的 SQLite 库。
pub fn assert_safe_audit_db_target(db_path: &Path) -> Result<(), String> {
    if !db_path.exists() {
        return Ok(());
    }
    let meta = fs::metadata(db_path).map_err(|e| format!("读取 audit-db 信息失败: {e}"))?;
    if meta.is_dir() {
        return Err(format!("路径冲突保护：audit-db ({}) 是目录，已拒绝写入。", db_path.display()));
    }
    if meta.len() == 0 {
        return Ok(());
    }
    if !is_sqlite_file(db_path)? {
        return Err(format!(
            "路径冲突保护：audit-db ({}) 已存在且不是 SQLite 数据库文件，已拒绝写入。",
            db_path.display()
        ));
    }
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("只读检查 audit-db 失败 ({}): {e}", db_path.display()))?;
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .map_err(|e| format!("读取 sqlite_master 失败: {e}"))?;
    let names = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| format!("遍历表名失败: {e}"))?;
    let mut foreign = Vec::new();
    for name in names.flatten() {
        if !name.starts_with("audit_") && !name.starts_with("sqlite_") {
            foreign.push(name);
        }
    }
    if !foreign.is_empty() {
        let preview: Vec<_> = foreign.into_iter().take(8).collect();
        return Err(format!(
            "路径冲突保护：audit-db ({}) 含非审计表 [{}]，疑似源库或业务数据库，已拒绝写入。",
            db_path.display(),
            preview.join(", ")
        ));
    }
    Ok(())
}

pub fn collect_protected_sources(
    data_dir: Option<&Path>,
    state_db: Option<&Path>,
    cross_db: Option<&Path>,
    artifacts_db: Option<&Path>,
    receipts_db: Option<&Path>,
    dag_db: Option<&Path>,
    rust_samples: Option<&Path>,
) -> Vec<ProtectedEntry> {
    let mut out = Vec::new();
    let mut push_opt = |p: Option<PathBuf>, label: &str, is_sqlite: bool| {
        if let Some(path) = p {
            out.push(ProtectedEntry {
                path,
                label: label.to_string(),
                is_sqlite,
            });
        }
    };
    push_opt(
        state_db.map(|p| p.to_path_buf()).or_else(|| data_dir.map(|d| d.join("state.sqlite"))),
        "state.sqlite",
        true,
    );
    push_opt(
        cross_db.map(|p| p.to_path_buf()).or_else(|| data_dir.map(|d| d.join("cross-harness.sqlite"))),
        "cross-harness.sqlite",
        true,
    );
    push_opt(
        artifacts_db.map(|p| p.to_path_buf()).or_else(|| data_dir.map(|d| d.join("collaboration-artifacts.sqlite"))),
        "collaboration-artifacts.sqlite",
        true,
    );
    push_opt(
        receipts_db.map(|p| p.to_path_buf()).or_else(|| data_dir.map(|d| d.join("command-receipts.sqlite"))),
        "command-receipts.sqlite",
        true,
    );
    push_opt(
        dag_db.map(|p| p.to_path_buf()).or_else(|| data_dir.map(|d| d.join("workflow-dag.sqlite"))),
        "workflow-dag.sqlite",
        true,
    );
    push_opt(rust_samples.map(|p| p.to_path_buf()), "rust-samples", false);
    out
}

pub fn has_parent_traversal(path_str: &str) -> bool {
    Path::new(path_str).components().any(|c| matches!(c, Component::ParentDir))
}
