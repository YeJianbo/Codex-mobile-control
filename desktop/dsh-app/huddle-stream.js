// @cmc/huddle stream session core (main-process side, CJS).
//
// The gateway huddle stream (GET /api/console-management/huddle/stream) is
// a never-ending SSE response, so it must never ride the request/response
// chat:api IPC. Instead the main process owns one gateway stream at a time
// and forwards each `data:` payload to the renderer; the renderer stops it
// through huddle:stream-stop (panel close / document hidden). This module
// holds only the pure parsing + lifecycle logic so it can be headless
// tested with a fake opener; main.js supplies the real gateway opener.
'use strict';

// Split a buffered SSE text stream into complete `data:` payloads.
// Heartbeat comments (`: heartbeat`) and non-data lines are dropped.
// Returns the unconsumed tail as `rest` for the next chunk.
function parseSseBuffer(buffer) {
  const text = String(buffer || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const parts = text.split('\n\n');
  const rest = parts.pop() || '';
  const messages = [];
  for (const block of parts) {
    const dataLines = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''));
    if (dataLines.length) messages.push(dataLines.join('\n'));
  }
  return { messages, rest };
}

// One stream lifecycle: start() opens at most one upstream connection,
// stop() destroys it and mutes late callbacks, end fires exactly once.
function createHuddleStreamSession({ open, onSnapshot, onEnd }) {
  let stopped = false;
  let ended = false;
  let handle = null;
  let buffer = '';
  const finish = (error) => {
    if (ended || stopped) return;
    ended = true;
    handle = null;
    onEnd(error || null);
  };
  return {
    start() {
      if (handle || stopped) return;
      buffer = '';
      handle = open({
        onChunk: (chunk) => {
          if (stopped) return;
          const parsed = parseSseBuffer(buffer + String(chunk || ''));
          buffer = parsed.rest;
          for (const message of parsed.messages) {
            if (stopped) return;
            onSnapshot(message);
          }
        },
        onEnd: finish,
      });
    },
    stop() {
      stopped = true;
      const current = handle;
      handle = null;
      try { if (typeof current === 'function') current(); } catch { /* destroy is best-effort */ }
    },
    get active() { return Boolean(handle); },
  };
}

module.exports = { parseSseBuffer, createHuddleStreamSession };
