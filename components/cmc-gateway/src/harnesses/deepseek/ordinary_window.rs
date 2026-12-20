//! Ordinary-window DeepSeek session reads.

use serde_json::{Value};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use super::*;

pub(super) const ORDINARY_WINDOW_CHUNK_SIZE: usize = 64 * 1024;
pub(super) const ORDINARY_HEADER_CHUNK_SIZE: usize = 512;

pub(super) fn parse_ordinary_window_lines<I>(chunks: I, start_offset: u64, rows: &mut Vec<Value>)
where
    I: IntoIterator<Item = (u64, Vec<u8>)>,
{
    let mut line_buf = Vec::new();
    for (chunk_start, chunk) in chunks {
        let skip = start_offset.saturating_sub(chunk_start);
        if skip >= chunk.len() as u64 {
            continue;
        }
        for &byte in &chunk[skip as usize..] {
            if byte == b'\n' {
                let line = String::from_utf8_lossy(&line_buf);
                if let Some(row) = parse_line(line.as_ref()) {
                    rows.push(row);
                }
                line_buf.clear();
            } else {
                line_buf.push(byte);
            }
        }
    }
    if !line_buf.is_empty() {
        let line = String::from_utf8_lossy(&line_buf);
        if let Some(row) = parse_line(line.as_ref()) {
            rows.push(row);
        }
    }
}

pub(super) fn read_ordinary_window_session(
    file_path: &str,
    revision: &str,
    modified: f64,
    metadata_only: bool,
    turns: f64,
    overrides: Option<&Overrides>,
    home: &str,
    allow_missing_overrides: bool,
) -> Result<Option<Value>, String> {
    let threshold = deepseek_turn_threshold(turns);
    if threshold.is_nan() || threshold == f64::INFINITY {
        return Ok(None);
    }
    let mut file = fs::File::open(file_path).map_err(|error| error.to_string())?;
    let file_len = file.metadata().map_err(|error| error.to_string())?.len();
    if file_len == 0 {
        return Ok(None);
    }
    let mut header_bytes = Vec::new();
    let mut offset = 0u64;
    let mut header_chunk = [0u8; ORDINARY_HEADER_CHUNK_SIZE];
    let data_start = loop {
        let read = file
            .read(&mut header_chunk)
            .map_err(|error| error.to_string())?;
        if read == 0 {
            return Ok(None);
        }
        if let Some(index) = header_chunk[..read].iter().position(|&byte| byte == b'\n') {
            header_bytes.extend_from_slice(&header_chunk[..index]);
            break offset + index as u64 + 1;
        }
        header_bytes.extend_from_slice(&header_chunk[..read]);
        offset += read as u64;
    };
    if data_start >= file_len {
        return Ok(None);
    }
    let mut pos = file_len;
    let mut chunks_rev: Vec<(u64, Vec<u8>)> = Vec::new();
    let mut line_rev = Vec::new();
    let mut seen = 0usize;
    let mut selected_start = None;
    'chunks: while pos > data_start {
        let read_start = pos
            .saturating_sub(ORDINARY_WINDOW_CHUNK_SIZE as u64)
            .max(data_start);
        let read_len = (pos - read_start) as usize;
        let mut chunk = vec![0u8; read_len];
        file.seek(SeekFrom::Start(read_start))
            .map_err(|error| error.to_string())?;
        file.read_exact(&mut chunk)
            .map_err(|error| error.to_string())?;
        let mut cursor = read_len;
        while cursor > 0 {
            let mut newline = None;
            let mut index = cursor;
            while index > 0 {
                index -= 1;
                if chunk[index] == b'\n' {
                    newline = Some(index);
                    break;
                }
            }
            let Some(newline) = newline else {
                line_rev.extend(chunk[..cursor].iter().rev());
                break;
            };
            line_rev.extend(chunk[newline + 1..cursor].iter().rev());
            line_rev.reverse();
            let line = String::from_utf8_lossy(&line_rev);
            let is_turn = is_deepseek_turn_start_line(line.as_ref());
            line_rev.clear();
            let line_start = read_start + newline as u64 + 1;
            cursor = newline;
            if is_turn {
                let previous = seen;
                seen += 1;
                if previous as f64 >= threshold {
                    if line_start == data_start {
                        return Ok(None);
                    }
                    selected_start = Some(line_start);
                    chunks_rev.push((read_start, chunk));
                    break 'chunks;
                }
            }
        }
        chunks_rev.push((read_start, chunk));
        pos = read_start;
    }
    let header_text = String::from_utf8_lossy(&header_bytes);
    if let Some(selected_start) = selected_start {
        let Some(header) = parse_line(header_text.as_ref()).filter(js_truthy) else {
            return Ok(Some(Value::Null));
        };
        let effective = match overrides {
            Some(overrides) => Some(overrides),
            None if allow_missing_overrides => None,
            None => return Ok(None),
        };
        let mut rows = vec![header];
        parse_ordinary_window_lines(
            chunks_rev.into_iter().rev(),
            selected_start,
            &mut rows,
        );
        return session_from_rows(
            &rows,
            file_path,
            revision,
            modified,
            metadata_only,
            effective,
            home,
        )
        .map(Some);
    }
    if overrides.is_none() && !allow_missing_overrides {
        return Ok(None);
    }
    let mut rows = Vec::new();
    if let Some(row) = parse_line(header_text.as_ref()) {
        rows.push(row);
    }
    parse_ordinary_window_lines(
        chunks_rev.into_iter().rev(),
        data_start,
        &mut rows,
    );
    session_from_rows(
        &rows,
        file_path,
        revision,
        modified,
        metadata_only,
        overrides,
        home,
    )
    .map(Some)
}

pub(super) fn read_session_core(input: &Value) -> Result<Value, String> {
    read_session_core_with(input, false)
}

pub(super) fn read_session_core_with(input: &Value, allow_missing_overrides: bool) -> Result<Value, String> {
    let (file, revision, modified, metadata_only) = session_file_params(input)?;
    let (window_defined, turns) = parse_window(input)?;
    let overrides = parse_overrides(input)?;
    let home = native_home(input);
    let compressed = file.ends_with(".zstd");
    if window_defined && !compressed && (overrides.is_some() || allow_missing_overrides) {
        if let Some(session) = read_ordinary_window_session(
            file,
            revision,
            modified,
            metadata_only,
            turns,
            overrides.as_ref(),
            &home,
            allow_missing_overrides,
        )? {
            return Ok(session);
        }
    }
    let raw = fs::read(file).map_err(|error| error.to_string())?;
    if window_defined && compressed {
        if let Some(overrides) = overrides.as_ref() {
            if let Some(session) = tail_zstd(
                &raw,
                turns,
                file,
                revision,
                modified,
                metadata_only,
                overrides,
                &home,
            )? {
                return Ok(session);
            }
        }
    }
    let body = if compressed { log_body(&raw)? } else { raw };
    let text = String::from_utf8_lossy(&body);
    let lines: Vec<&str> = text.split('\n').collect();
    let start = if window_defined {
        deepseek_turn_start(&lines, turns)
    } else {
        1
    };
    if start <= 1 {
        let rows = parse_all_lines(&lines);
        return session_from_rows(
            &rows,
            file,
            revision,
            modified,
            metadata_only,
            overrides.as_ref(),
            &home,
        );
    }
    let Some(header) = parse_line(lines[0]).filter(js_truthy) else {
        return Ok(Value::Null);
    };
    let mut rows = Vec::new();
    rows.push(header);
    rows.extend(parse_lines_range(&lines, start));
    let effective = match overrides {
        Some(overrides) => Some(overrides),
        None => Some(deepseek_overrides(&lines, modified)?),
    };
    session_from_rows(
        &rows,
        file,
        revision,
        modified,
        metadata_only,
        effective.as_ref(),
        &home,
    )
}
