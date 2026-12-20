// Session tail hub for @cmc/huddle split panels (desktop transport side).
//
// The gateway transport funnels every gateway/local session event through
// onGatewayEvent (after its own double-delivery suppression). This hub is
// a passive tap on that funnel: subscribers observe a bounded ring of
// recent lightweight events per session without opening any new upstream
// connection and without touching the transport's own follow/subscribe
// ownership (localSubscribe / localAgentSubscribe / followQueues), so
// releasing a tail subscription can never disturb the open single chat.
//
// Delivery rules:
// - Only sessions with at least one subscriber keep a ring (bounded) and
//   seen-id set (bounded); the last unsubscribe drops both.
// - Duplicate eventIds (gateway reconnect replays) are delivered once.
// - Subscriber callbacks are isolated: one throwing callback cannot break
//   the others or the transport's convert pipeline.

const RING_SIZE = 40;
const SEEN_SIZE = 200;
const STEP_EVENTS = new Set(['turn.started', 'turn.completed', 'tool.started', 'tool.completed', 'tool.failed', 'tool.cancelled', 'tool.canceled']);

const str = (value) => (typeof value === 'string' ? value : '');

/** Reduce a raw session event to the lightweight tail shape (or null to skip). */
export function lightTailEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const type = str(event.type);
  if (!type || type === 'tool.output') return null;
  const commentary = type === 'message.delta' && event.phase === 'commentary' && (!event.role || event.role === 'assistant');
  if (type === 'message.delta' && !commentary) return null;
  const files = Array.isArray(event.files)
    ? event.files.map((f) => str(f)).filter(Boolean)
    : [];
  const text = commentary ? str(event.text || event.delta).slice(0, 2048)
    : str(event.text || event.message || event.detail || event.title || event.output);
  if (!text && !files.length && !STEP_EVENTS.has(type)) return null;
  return {
    id: str(event.eventId || event.id),
    type,
    eventId: str(event.eventId),
    itemId: str(event.itemId || event.callId),
    turnId: str(event.turnId),
    status: str(event.status),
    ...(commentary ? { phase: 'commentary', textComplete: event.textComplete === true, textSnapshot: event.textSnapshot === true } : {}),
    threadId: str(event.threadId),
    text,
    toolName: str(event.toolName || event.name),
    files,
    createdAt: str(event.createdAt),
  };
}

export class SessionTailHub {
  constructor() {
    this.subscribers = new Map(); // sessionId -> Set<callback>
    this.rings = new Map();       // sessionId -> light events[]
    this.seen = new Map();        // sessionId -> { set:Set<id>, order:string[] }
  }

  /** Subscribe to one session's tail; returns the unsubscribe function. */
  subscribe(sessionId, callback) {
    const id = str(sessionId);
    if (!id || typeof callback !== 'function') return () => {};
    let set = this.subscribers.get(id);
    if (!set) {
      set = new Set();
      this.subscribers.set(id, set);
    }
    set.add(callback);
    return () => {
      const current = this.subscribers.get(id);
      if (!current) return;
      current.delete(callback);
      if (!current.size) {
        // Last subscriber gone: release ring and dedupe state for the session.
        this.subscribers.delete(id);
        this.rings.delete(id);
        this.seen.delete(id);
      }
    };
  }

  subscriberCount(sessionId) {
    return this.subscribers.get(str(sessionId))?.size || 0;
  }

  sessionCount() {
    return this.subscribers.size;
  }

  snapshot(sessionId) {
    return (this.rings.get(str(sessionId)) || []).slice();
  }

  /**
   * Offer one raw event (already past the transport's source suppression).
   * Returns true when a lightweight event was fanned out to subscribers.
   */
  publish(sessionId, event) {
    const id = str(sessionId) || str(event?.threadId);
    if (!id) return false;
    const set = this.subscribers.get(id);
    if (!set || !set.size) return false;
    const light = lightTailEvent(event);
    if (!light) return false;
    if (light.id) {
      let seen = this.seen.get(id);
      if (!seen) {
        seen = { set: new Set(), order: [] };
        this.seen.set(id, seen);
      }
      if (seen.set.has(light.id)) return false;
      seen.set.add(light.id);
      seen.order.push(light.id);
      while (seen.order.length > SEEN_SIZE) {
        const oldest = seen.order.shift();
        seen.set.delete(oldest);
      }
    }
    let ring = this.rings.get(id);
    if (!ring) {
      ring = [];
      this.rings.set(id, ring);
    }
    ring.push(light);
    while (ring.length > RING_SIZE) ring.shift();
    for (const callback of [...set]) {
      try { callback(light); } catch { /* one bad subscriber must not break the rest */ }
    }
    return true;
  }
}
