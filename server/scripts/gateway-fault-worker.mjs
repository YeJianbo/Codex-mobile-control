import { DatabaseSync } from 'node:sqlite';
import readline from 'node:readline';

function parseArgs() {
  const args = process.argv.slice(2);
  const options = {
    db: '',
    mode: 'exclusive', // 'exclusive' | 'immediate'
    durationMs: 1000,
    stayLocked: false,
    action: 'rollback', // 'commit' | 'rollback'
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--db' && i + 1 < args.length) {
      options.db = args[++i];
    } else if (arg === '--mode' && i + 1 < args.length) {
      options.mode = args[++i];
    } else if (arg === '--duration-ms' && i + 1 < args.length) {
      options.durationMs = Number(args[++i]) || 1000;
    } else if (arg === '--stay-locked') {
      options.stayLocked = true;
    } else if (arg === '--action' && i + 1 < args.length) {
      options.action = args[++i];
    }
  }

  if (!options.db) {
    process.stderr.write('Missing required argument --db <path>\n');
    process.exit(1);
  }
  return options;
}

async function main() {
  const options = parseArgs();
  let db;
  try {
    db = new DatabaseSync(options.db);
    db.exec('PRAGMA busy_timeout = 3000');
    
    // Acquire lock
    const beginSql = options.mode === 'exclusive' ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE';
    const lockStart = Date.now();
    db.exec(beginSql);
    const lockedAt = Date.now();

    process.stdout.write(JSON.stringify({
      status: 'locked',
      pid: process.pid,
      mode: options.mode,
      acquiredMs: lockedAt - lockStart,
      lockedAt
    }) + '\n');

    if (options.stayLocked) {
      // Wait for signal/line/data on stdin to release
      await new Promise(resolve => {
        const rl = readline.createInterface({ input: process.stdin });
        rl.on('line', () => {
          rl.close();
          resolve();
        });
        process.stdin.on('data', () => resolve());
        process.on('SIGTERM', () => resolve());
        process.on('SIGINT', () => resolve());
      });
    } else {
      await new Promise(resolve => setTimeout(resolve, options.durationMs));
    }

    if (options.action === 'commit') {
      db.exec('COMMIT');
    } else {
      db.exec('ROLLBACK');
    }

    const releasedAt = Date.now();
    process.stdout.write(JSON.stringify({
      status: 'released',
      pid: process.pid,
      heldMs: releasedAt - lockedAt,
      releasedAt
    }) + '\n');

    db.close();
    process.exit(0);
  } catch (err) {
    process.stderr.write(JSON.stringify({
      status: 'error',
      pid: process.pid,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined
    }) + '\n');
    if (db) {
      try { db.close(); } catch {}
    }
    process.exit(1);
  }
}

main();
