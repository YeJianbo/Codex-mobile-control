//! DeepSeek log framing, zstd decompression and turn boundaries.

use std::io::{Read};
use super::*;

pub(super) fn log_frames(raw: &[u8]) -> Result<Vec<(usize, usize)>, String> {
    let mut frames = Vec::new();
    let mut offset = 0usize;
    while offset < raw.len() {
        let start = offset;
        if raw.len() - offset < 5 {
            break;
        }
        if u32::from_le_bytes([
            raw[offset],
            raw[offset + 1],
            raw[offset + 2],
            raw[offset + 3],
        ]) != 0xfd2f_b528
        {
            return Err("Invalid DeepSeek Zstandard frame".to_string());
        }
        offset += 4;
        let descriptor = raw[offset] as u32;
        offset += 1;
        if descriptor & 24 != 0 {
            return Err("Invalid DeepSeek Zstandard descriptor".to_string());
        }
        let flag = descriptor >> 6;
        let single = descriptor & 32 != 0;
        let dict = descriptor & 3;
        let header_extra = (if single { 0 } else { 1 })
            + if dict == 3 { 4 } else { dict as usize }
            + if flag == 0 {
                if single {
                    1
                } else {
                    0
                }
            } else {
                1usize << flag
            };
        offset = offset.saturating_add(header_extra);
        if offset > raw.len() {
            break;
        }
        let mut complete = false;
        while offset.saturating_add(3) <= raw.len() {
            let block = (raw[offset] as u32)
                | ((raw[offset + 1] as u32) << 8)
                | ((raw[offset + 2] as u32) << 16);
            offset += 3;
            let kind = (block >> 1) & 3;
            if kind == 3 {
                return Err("Invalid DeepSeek Zstandard block".to_string());
            }
            let extra = if kind == 1 {
                1usize
            } else {
                (block >> 3) as usize
            };
            offset = offset.saturating_add(extra);
            if offset > raw.len() {
                break;
            }
            if block & 1 != 0 {
                complete = true;
                break;
            }
        }
        if !complete {
            break;
        }
        if descriptor & 4 != 0 {
            offset = offset.saturating_add(4);
        }
        if offset > raw.len() {
            break;
        }
        frames.push((start, offset));
    }
    Ok(frames)
}

pub(super) fn decompress_frame(frame: &[u8], max_output: usize) -> Result<Vec<u8>, String> {
    let mut decoder = zstd::stream::read::Decoder::new(frame).map_err(|error| error.to_string())?;
    let mut output = Vec::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = decoder
            .read(&mut buffer)
            .map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        if read > max_output.saturating_sub(output.len()) {
            return Err("DeepSeek log output exceeds limit".to_string());
        }
        output.extend_from_slice(&buffer[..read]);
    }
    Ok(output)
}

pub(super) fn log_body(raw: &[u8]) -> Result<Vec<u8>, String> {
    let frames = log_frames(raw)?;
    let mut output = Vec::new();
    for (start, end) in frames {
        let remaining = MAX_BODY_OUTPUT
            .checked_sub(output.len())
            .ok_or_else(|| "DeepSeek log output exceeds limit".to_string())?;
        let body = decompress_frame(&raw[start..end], remaining)?;
        output.extend_from_slice(&body);
    }
    Ok(output)
}

pub(super) fn turn_start_count(text: &str) -> usize {
    text.matches("\"type\":\"turn/start\"").count()
}

pub(super) fn log_tail_text(raw: &[u8], turns: f64) -> Result<Option<String>, String> {
    let frames = log_frames(raw)?;
    if frames.is_empty() {
        return Ok(None);
    }
    let mut parts: Vec<String> = Vec::new();
    let mut index = frames.len() as isize - 1;
    let mut count = 0.0f64;
    while index >= 0 {
        let (start, end) = frames[index as usize];
        let body = match decompress_frame(&raw[start..end], MAX_FRAME_OUTPUT) {
            Ok(body) => body,
            Err(_) => return Ok(None),
        };
        let chunk = String::from_utf8_lossy(&body).into_owned();
        count += turn_start_count(&chunk) as f64;
        parts.push(chunk);
        if count >= turns + 1.0 {
            break;
        }
        index -= 1;
    }
    if index > 0 {
        let (start, end) = frames[0];
        let body = match decompress_frame(&raw[start..end], MAX_FRAME_OUTPUT) {
            Ok(body) => body,
            Err(_) => return Ok(None),
        };
        parts.push(String::from_utf8_lossy(&body).into_owned());
    }
    parts.reverse();
    let mut text = String::new();
    for part in parts {
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(&part);
    }
    Ok(Some(text))
}

pub(super) fn deepseek_turn_threshold(turns: f64) -> f64 {
    if turns > 0.0 {
        turns
    } else if turns.is_nan() {
        f64::NAN
    } else {
        0.0
    }
}

pub(super) fn is_deepseek_turn_start_line(line: &str) -> bool {
    line.contains("\"type\":\"turn/start\"")
}

pub(super) fn deepseek_turn_start(lines: &[&str], turns: f64) -> usize {
    let threshold = deepseek_turn_threshold(turns);
    let mut seen = 0usize;
    let mut index = lines.len() as isize - 1;
    while index >= 1 {
        let line = lines[index as usize];
        if !is_deepseek_turn_start_line(line) {
            index -= 1;
            continue;
        }
        let previous = seen;
        seen += 1;
        if previous as f64 >= threshold {
            return index as usize;
        }
        index -= 1;
    }
    1
}
