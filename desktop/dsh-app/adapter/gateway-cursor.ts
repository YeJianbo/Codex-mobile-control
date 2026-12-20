/**
 * Gateway WS replay cursor: the single most recent server eventId received
 * on the current socket scope. Only that last id is ever sent back on
 * reconnect (?lastEventId=), so no per-frame collection is kept.
 *
 * EventHub stamps eventId at the TOP LEVEL of every published frame
 * (replays keep the same id plus replayed:true); direct control frames
 * (connected/pong/focused) carry none. An id is stored only when sendable:
 * non-empty and at most 512 chars (the server closes upgrades carrying a
 * longer cursor, so an unsendable id must never replace the cursor).
 *
 * Scoped to the ticket identity (endpoint origin plus the main-process
 * opaque gatewaySession generation when present): any scope change clears
 * the cursor first, so neither the reconnect URL nor later frames can
 * carry the previous scope's eventId. In-memory only: dies with the
 * transport instance (page reload / full reset).
 */
export const MAX_GATEWAY_EVENT_ID_LENGTH = 512

export class GatewayEventCursor {
  private cursor: string | undefined
  private scope: string | undefined

  reset(): void {
    this.cursor = undefined
    this.scope = undefined
  }

  remember(eventId: unknown): void {
    if (typeof eventId !== 'string' || !eventId || eventId.length > MAX_GATEWAY_EVENT_ID_LENGTH) return
    this.cursor = eventId
  }

  currentScope(): string | undefined {
    return this.scope
  }

  forScope(scope: string): string | undefined {
    if (this.scope !== scope) {
      this.reset()
      this.scope = scope
    }
    return this.cursor
  }
}
