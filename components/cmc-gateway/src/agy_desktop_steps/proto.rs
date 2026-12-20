pub(crate) enum Wire<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
}

fn read_varint(data: &[u8], offset: &mut usize) -> Result<u64, ()> {
    let mut value: u128 = 0;
    let mut shift: u32 = 0;
    for _ in 0..10 {
        if *offset >= data.len() {
            return Err(());
        }
        let byte = data[*offset];
        *offset += 1;
        value |= u128::from(byte & 0x7f) << shift;
        if (byte & 0x80) == 0 {
            return u64::try_from(value).map_err(|_| ());
        }
        shift += 7;
    }
    Err(())
}

pub(crate) fn walk_fields(data: &[u8]) -> Result<Vec<(u64, Wire<'_>)>, ()> {
    let mut offset = 0usize;
    let mut out = Vec::new();
    while offset < data.len() {
        let tag = read_varint(data, &mut offset)?;
        let field = tag / 8;
        let wire = tag % 8;
        if field == 0 || wire == 3 || wire == 4 {
            return Err(());
        }
        match wire {
            0 => {
                let v = read_varint(data, &mut offset)?;
                out.push((field, Wire::Varint(v)));
            }
            2 => {
                let size = usize::try_from(read_varint(data, &mut offset)?).map_err(|_| ())?;
                let end = offset
                    .checked_add(size)
                    .filter(|&e| e <= data.len())
                    .ok_or(())?;
                out.push((field, Wire::Bytes(&data[offset..end])));
                offset = end;
            }
            1 => {
                offset = offset
                    .checked_add(8)
                    .filter(|&e| e <= data.len())
                    .ok_or(())?;
            }
            5 => {
                offset = offset
                    .checked_add(4)
                    .filter(|&e| e <= data.len())
                    .ok_or(())?;
            }
            _ => return Err(()),
        }
    }
    Ok(out)
}

pub(super) fn try_walk(data: &[u8]) -> Option<Vec<(u64, Wire<'_>)>> {
    if data.is_empty() {
        return None;
    }
    let fields = walk_fields(data).ok()?;
    (!fields.is_empty()).then_some(fields)
}

pub(crate) fn first_bytes<'a>(fields: &'a [(u64, Wire<'a>)], id: u64) -> Option<&'a [u8]> {
    fields.iter().find_map(|(k, v)| match v {
        Wire::Bytes(b) if *k == id => Some(*b),
        _ => None,
    })
}

pub(crate) fn first_varint(fields: &[(u64, Wire<'_>)], id: u64) -> Option<u64> {
    fields.iter().find_map(|(k, v)| match v {
        Wire::Varint(n) if *k == id => Some(*n),
        _ => None,
    })
}

pub(super) fn first_text(fields: &[(u64, Wire<'_>)], id: u64) -> String {
    first_bytes(fields, id)
        .map(|b| String::from_utf8_lossy(b).into_owned())
        .unwrap_or_default()
}

pub(super) fn unwrap_proto_text(bytes: &[u8]) -> String {
    if let Some(sub) = try_walk(bytes) {
        let f1 = first_text(&sub, 1);
        if !f1.is_empty() {
            return f1;
        }
    }
    String::from_utf8_lossy(bytes).into_owned()
}

pub(super) fn all_bytes<'a>(fields: &'a [(u64, Wire<'a>)], id: u64) -> impl Iterator<Item = &'a [u8]> + 'a {
    fields.iter().filter_map(move |(k, v)| match v {
        Wire::Bytes(b) if *k == id => Some(*b),
        _ => None,
    })
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub(super) fn file_uri_to_local(uri: &str) -> String {
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if !trimmed.starts_with("file://") {
        let b = trimmed.as_bytes();
        if cfg!(windows)
            && b.len() >= 3
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && b[2] == b'/'
        {
            return trimmed.replace('/', "\\");
        }
        return trimmed.to_owned();
    }
    let Some(mut local) = percent_decode(&trimmed["file://".len()..]) else {
        return trimmed.to_owned();
    };
    let b = local.as_bytes();
    if b.len() >= 4 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b':' && b[3] == b'/' {
        local.remove(0);
    }
    if cfg!(windows) {
        local.replace('/', "\\")
    } else {
        local
    }
}

pub(super) fn path_basename(p: &str) -> &str {
    p.rsplit(['/', '\\']).next().unwrap_or(p)
}

pub(super) fn strip_step_timestamps(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let mut lines: Vec<&str> = Vec::new();
    for line in text.split('\n') {
        let clean = line.strip_suffix('\r').unwrap_or(line);
        if clean.starts_with("Created At:") || clean.starts_with("Completed At:") {
            continue;
        }
        lines.push(clean);
    }
    lines.join("\n").trim().to_owned()
}
