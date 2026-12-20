/**
 * Busy-send delivery decision for DSH desktop prompt submissions.
 *
 * Mirrors the Android (NativeViewModel) and Web (console.js) primary-send
 * semantics: while a turn is running — or a queue already exists, so FIFO
 * order must win — a primary prompt submission is queued, never steered
 * into the active turn. Steering into the running turn happens only
 * through the explicit queue-item steer action (session/updateQueue with
 * kind "steer"), which bypasses this decision entirely.
 *
 * A pending-create (blank) session is never queued: its first prompt is
 * the create call itself.
 */
export interface PromptDeliveryInput {
  /** The addressed session currently has a running turn. */
  running: boolean;
  /** A local prompt queue already holds entries for this session. */
  queued: boolean;
  /** The session is a pending blank create with no real thread yet. */
  pendingCreate: boolean;
}

export function shouldEnqueuePrompt(input: PromptDeliveryInput): boolean {
  return !input.pendingCreate && (input.running || input.queued);
}
