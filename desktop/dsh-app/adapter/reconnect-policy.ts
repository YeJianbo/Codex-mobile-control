/**
 * Gateway WS reconnect backoff policy: the bounded delay chain and the
 * stability window that decides when a socket has lived long enough to
 * reset the chain. Pure attempt accounting; timers and queue failure stay
 * with the transport.
 *
 * A transient close keeps the $events queues registered (the last valid
 * snapshot stays on screen); only exhaustion of this chain fails them.
 * A socket that survives the stability window proves the gateway healthy,
 * so the next outage starts again at the first delay. A socket that dies
 * seconds after connecting is a failed attempt: the escalated attempt
 * count is kept, the backoff climbs to the cap and exhausts instead of
 * hot-looping on the first delay forever.
 */
export const WS_RECONNECT_DELAYS_MS = [800, 2000, 5000, 12000, 30000] as const
export const WS_STABLE_SOCKET_MS = 30000

export class WsReconnectPolicy {
  attempt = 0

  /** Delay before the next retry, or undefined when the episode is
   * exhausted (the attempt counter resets for the next episode). */
  nextDelay(): number | undefined {
    if (this.attempt >= WS_RECONNECT_DELAYS_MS.length) {
      this.attempt = 0
      return undefined
    }
    return WS_RECONNECT_DELAYS_MS[this.attempt++]
  }

  /** A close after a stable-lived socket ends the outage episode. */
  noteSocketClosed(livedMs: number | undefined): void {
    if (livedMs !== undefined && livedMs >= WS_STABLE_SOCKET_MS) this.attempt = 0
  }
}
