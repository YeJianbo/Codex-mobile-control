import {rustRead} from './rustRead.js';

// Rust reverse-probes the last 16MB of a rollout and returns only the raw
// lines that can become question events (request_user_input_async,
// send_user_message_question_reply, task_started/task_complete/turn_aborted),
// newest first, cut at the first genuine task_started (included) or at the
// file head. JSON parsing and event conversion stay in codexSessions.ts.
// Compressed `.jsonl.zst` rollouts use the same Rust probe.
//
// The thread probe caps encoded replies at 64 KiB before IPC. Oversized
// turns use the file reader on the worker with its usual larger budget.
//
// Three outcomes, kept distinct:
// - `string[]` (possibly empty): a determined result — the turn start or the
//   file head was reached inside the probe window.
// - `null`: Rust is uncertain or the turn start is beyond the probe window;
//   the caller must use the existing Rust history reads.
// - `undefined`: the Rust path faulted (transport failure, read error, an
//   oversized/malformed reply, or an older binary without the thread form);
//   never a determined empty result.
const MAX_REPLY_BYTES = 64 * 1024;

function stringLines(lines: unknown): string[] | null | undefined {
  if (lines === null) return null;
  if (!Array.isArray(lines) || lines.some(line => typeof line !== 'string')) return undefined;
  return lines;
}

export async function recentQuestionLines(file: string): Promise<string[] | null | undefined> {
  return stringLines(await rustRead<unknown>('approval', {file}));
}

export async function recentQuestionLinesForThread(
  home: string,
  threadId: string,
): Promise<string[] | null | undefined> {
  const lines = stringLines(await rustRead<unknown>('approval', {threadId, home}));
  if (!lines) return lines;
  let total = 2;
  for (const line of lines) {
    total += Buffer.byteLength(line) + 3;
    if (total > MAX_REPLY_BYTES) return undefined;
  }
  return lines;
}
