/**
 * Structured subagent completion receipts: the server's optional
 * `event.subagentReceipt` on `tool.completed` events for
 * `subagent-notification:` items — `{ taskId, childId, roundId,
 * roundOrdinal, state, version }` with a terminal state (completed /
 * failed / interrupted).
 *
 * Real-contract semantics (server crossHarnessTasks.notifyCompletion):
 * - `roundId` is the true round.id string — the identity the HTTP
 *   /tasks/status and wait surfaces accept. `roundOrdinal` is the
 *   database `rounds.rowid` and the ONLY legitimate round ordering: a
 *   strictly older ordinal is an expired replay and is rejected; a newer
 *   ordinal supersedes. Round names from legacy detail text are never
 *   used for ordering. Legacy notifications that carried the rowid as a
 *   numeric `roundId` (and no `roundOrdinal`) still order by that value.
 * - `version` is the server's resultVersion HASH. It is an idempotency
 *   identity, never an orderable number: the same hash seen again for the
 *   same round is a duplicate; a new hash in the same round is a
 *   legitimate same-round update; a hash already processed in an older
 *   round can never re-enter once a newer round has been applied.
 * - Receipts are isolated per caller scope (gateway scope + parent
 *   session, supplied by the adapter as `accept`'s scope argument), so
 *   the same child/task under another parent or gateway merges
 *   independently.
 *
 * Receipts without the field, or with a non-terminal/invalid one, are not
 * receipts at all here — callers keep the legacy detail-text protocol.
 */
export type SubagentReceiptState = 'completed' | 'failed' | 'interrupted'

export interface SubagentReceipt {
  taskId?: string
  childId?: string
  /** True round identity (server round.id). Legacy receipts carried the
   * rowid ordinal here as a number, canonicalized to digit strings by the
   * parser so those notifications keep ordering correctly. */
  roundId?: string
  /** rounds.rowid: ordering only, never identity. */
  roundOrdinal?: number
  state: SubagentReceiptState
  /** Result-version hash (idempotency identity, never ordered). */
  version?: string
}

interface AppliedReceipt {
  roundId?: string
  roundOrdinal?: number
  /** Version hashes already applied for the current round (bounded). */
  versions: Set<string>
}

// Same bounded-FIFO spirit as the adapter's other live-state maps.
const MAX_TRACKED_RECEIPTS = 512
const MAX_VERSIONS_PER_ROUND = 32

function terminalReceiptState(value: unknown): SubagentReceiptState | undefined {
  if (typeof value !== 'string') return undefined
  switch (value.trim().toLowerCase()) {
    case 'completed':
      return 'completed'
    case 'failed':
    case 'error':
      return 'failed'
    case 'interrupted':
    case 'cancelled':
    case 'canceled':
    case 'stopped':
      return 'interrupted'
    default:
      return undefined
  }
}

function cleanId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

// Canonical round identity: numeric ordinals normalize to digit strings
// (rowid numbers and digit strings both accepted); anything else opaque.
function canonicalRoundId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return String(Math.trunc(value))
  }
  const text = cleanId(value)
  if (!text) return undefined
  return /^\d+$/.test(text) ? (text.replace(/^0+/, '') || '0') : text
}

/** Validate an untrusted receipt payload; undefined means "no receipt"
 * (legacy protocol applies). Never copies anything beyond the six
 * documented fields. */
export function parseSubagentReceipt(value: unknown): SubagentReceipt | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const state = terminalReceiptState(raw.state)
  if (!state) return undefined
  const taskId = cleanId(raw.taskId)
  const childId = cleanId(raw.childId)
  if (!taskId && !childId) return undefined
  const roundId = canonicalRoundId(raw.roundId)
  const roundOrdinal = typeof raw.roundOrdinal === 'number' && Number.isFinite(raw.roundOrdinal) && raw.roundOrdinal >= 0
    ? Math.trunc(raw.roundOrdinal)
    : undefined
  const version = cleanId(raw.version)
  return {
    ...(taskId ? { taskId } : {}),
    ...(childId ? { childId } : {}),
    ...(roundId !== undefined ? { roundId } : {}),
    ...(roundOrdinal !== undefined ? { roundOrdinal } : {}),
    state,
    ...(version ? { version } : {}),
  }
}

function numericRoundId(roundId: string | undefined): string | null {
  return roundId !== undefined && /^\d+$/.test(roundId) ? roundId : null
}

/** Ordering ordinal for a receipt: `roundOrdinal` when present; legacy
 * notifications (numeric rowid carried as roundId, canonicalized to digit
 * strings by the parser) fall back to that value. Null when neither exists. */
function receiptOrdinal(receipt: Pick<SubagentReceipt, 'roundOrdinal' | 'roundId'>): number | null {
  if (receipt.roundOrdinal !== undefined) return receipt.roundOrdinal
  const numeric = numericRoundId(receipt.roundId)
  return numeric !== null ? Number(numeric) : null
}

export class SubagentReceiptLedger {
  private applied = new Map<string, AppliedReceipt>()

  /** Record a receipt if it is newer than what this scoped key already
   * applied. Returns false for duplicates (same version hash already
   * processed for the current round) and expired receipts (older round
   * ordinal, or a processed version replayed under another round). */
  accept(receipt: SubagentReceipt, scope = ''): boolean {
    const key = `${scope}|${receipt.childId ? `c:${receipt.childId}` : `t:${receipt.taskId}`}`
    const prev = this.applied.get(key)
    if (prev) {
      const newOrdinal = receiptOrdinal(receipt)
      const prevOrdinal = prev.roundOrdinal ?? receiptOrdinal(prev)
      if (newOrdinal !== null && prevOrdinal !== null) {
        if (newOrdinal < prevOrdinal) return false // older round replayed late
        if (newOrdinal > prevOrdinal) return this.record(key, receipt)
        return this.recordSameRound(key, prev, receipt)
      }
      if (receipt.roundId !== undefined && prev.roundId !== undefined
        && receipt.roundId !== prev.roundId) {
        // Opaque round identities cannot be ordered; a brand-new round
        // supersedes unless this exact version was already processed.
        if (receipt.version && prev.versions.has(receipt.version)) return false
        return this.record(key, receipt)
      }
      return this.recordSameRound(key, prev, receipt)
    }
    return this.record(key, receipt)
  }

  private recordSameRound(key: string, prev: AppliedReceipt, receipt: SubagentReceipt): boolean {
    if (!receipt.version || prev.versions.has(receipt.version)) return false
    // A same-round receipt may be the first to carry an explicit ordinal
    // (or an identity); remember it for later comparisons.
    if (prev.roundOrdinal === undefined) prev.roundOrdinal = receiptOrdinal(receipt) ?? undefined
    if (prev.roundId === undefined) prev.roundId = receipt.roundId
    prev.versions.add(receipt.version)
    while (prev.versions.size > MAX_VERSIONS_PER_ROUND) {
      const oldest = prev.versions.values().next().value as string | undefined
      if (!oldest) break
      prev.versions.delete(oldest)
    }
    this.applied.delete(key)
    this.applied.set(key, prev)
    return true
  }

  private record(key: string, receipt: SubagentReceipt): boolean {
    this.applied.delete(key)
    this.applied.set(key, {
      roundId: receipt.roundId,
      roundOrdinal: receiptOrdinal(receipt) ?? undefined,
      versions: new Set(receipt.version ? [receipt.version] : []),
    })
    while (this.applied.size > MAX_TRACKED_RECEIPTS) {
      const oldest = this.applied.keys().next().value as string | undefined
      if (!oldest) break
      this.applied.delete(oldest)
    }
    return true
  }
}
