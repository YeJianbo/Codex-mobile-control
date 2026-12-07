import fs from 'node:fs';
import path from 'node:path';

// The list is a materialized view of the Codex state database. The fingerprint
// changes whenever that database or its WAL changes, so a restored page cannot
// hide a thread that was archived or renamed while the console was stopped.
const MAX_ENTRIES = 24;
const MAX_AGE = 5 * 60 * 1000;
const MAX_FILE = 4 * 1024 * 1024;

export function stateFingerprint(home) {
  const parts = [];
  try {
    for (const name of fs.readdirSync(home)) {
      if (!/^state_\d+\.sqlite(?:-wal)?$/.test(name)) continue;
      try {
        const stat = fs.statSync(path.join(home, name));
        parts.push(`${name}:${stat.size}:${stat.mtimeMs}`);
      } catch {}
    }
    try {
      const stat = fs.statSync(path.join(home, 'session_index.jsonl'));
      parts.push(`index:${stat.size}:${stat.mtimeMs}`);
    } catch {}
  } catch {
    return '';
  }
  return parts.sort().join('|');
}

export class SessionListIndex {
  constructor(file) {
    this.file = file;
    this.entries = new Map();
    this.load();
  }

  load() {
    try {
      const text = fs.readFileSync(this.file, 'utf8');
      if (text.length > MAX_FILE) return;
      const data = JSON.parse(text);
      if (data?.version !== 1 || !data.entries || typeof data.entries !== 'object') return;
      for (const [key, entry] of Object.entries(data.entries)) {
        if (!entry || typeof entry.stamp !== 'string' || !Number.isFinite(entry.at) || !entry.value || typeof entry.value !== 'object') continue;
        this.entries.set(key, entry);
      }
    } catch {}
  }

  get(key, stamp, now = Date.now()) {
    const entry = this.entries.get(key);
    return entry && entry.stamp === stamp && now - entry.at < MAX_AGE ? entry.value : null;
  }

  put(key, stamp, value, now = Date.now()) {
    this.entries.set(key, {stamp, at: now, value});
    while (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value);
    this.save();
  }

  clear() {
    this.entries.clear();
    try { fs.rmSync(this.file, {force: true}); } catch {}
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), {recursive: true});
      const temp = `${this.file}.next`;
      fs.writeFileSync(temp, JSON.stringify({version: 1, entries: Object.fromEntries(this.entries)}));
      fs.renameSync(temp, this.file);
    } catch {}
  }
}
