use ring::digest::{digest, SHA256};
use rusqlite::{Connection, Result};
pub(super) fn legacy_round(
    db: &Connection,
    receipt: &str,
    parent: Option<&str>,
) -> Result<Option<String>> {
    let Some(hash) = receipt.strip_prefix("cross-result-") else {
        return Ok(None);
    };
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(None);
    }
    // Old rows may have no saved id. Keep this compatibility scan outside
    // the write lock, then recheck the derived identity in the transaction.
    let mut stmt = db.prepare(
        "SELECT r.id,r.taskId,r.resultVersion FROM rounds r JOIN tasks t ON t.id=r.taskId
        WHERE r.notifyParent=1 AND (?1 IS NULL OR t.parentId=?1)",
    )?;
    let mut rows = stmt.query([parent])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        if matches_legacy(
            receipt,
            &id,
            &row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?.as_deref(),
        ) {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

pub(super) fn matches_legacy(receipt: &str, id: &str, task: &str, version: Option<&str>) -> bool {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let Some(hash) = receipt
        .strip_prefix("cross-result-")
        .filter(|s| s.len() == 64)
    else {
        return false;
    };
    let matches = |seed: &str| {
        digest(&SHA256, seed.as_bytes())
            .as_ref()
            .iter()
            .zip(hash.as_bytes().chunks_exact(2))
            .all(|(&byte, pair)| pair == [HEX[(byte >> 4) as usize], HEX[(byte & 15) as usize]])
    };
    matches(id) || version.is_some_and(|v| matches(&format!("{task}\0{id}\0{v}")))
}
