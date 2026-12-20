/**
 * Type-only stand-ins for upstream packages whose runtime we do not ship.
 * The copied vendor components only use these as types; esbuild erases them.
 * Host slot rendering is provided by our container (see App.tsx).
 */
export type PropsRenderSlots<S = string> = {
  renderSlot: (slot: S, payload: any) => any
  renderSlotChain: (slot: S, payload: any, opts?: any) => any
}
export type PropsRenderFactories = { renderFactorySlot: (name: string, payload: any) => any }
export type FactoryComponentPropsOf<S = string> = any
export type Translate = (key: string, params?: Record<string, unknown>) => string

export type GroupKey = string
export type NodeReference = { key: string; groupPart?: string }
export type RenderEntry = { kind: 'node' | 'group'; key: string; groupPart?: string }
export type UserTextFacts = Record<string, unknown>
export type ConversationLocationDataStore = any
export type ConversationTurnDataMap = any
export type PendingSubmission = any
export type ObservableSnapshot<T> = {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => T
}
