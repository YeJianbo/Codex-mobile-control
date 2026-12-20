/**
 * Pointer anchoring for the shared context-menu overlay
 * (@deepseek-ai/dsh-client-ui-context-menu MenuOverlay).
 *
 * The overlay stores the trigger point computed upstream:
 *   - right-click: mouse clientX/clientY (row rect only when both are 0)
 *   - ellipsis button: button rect left/bottom
 *   - keyboard (ContextMenu / Shift+F10): row rect left/bottom
 * and passes it to the primitives Menu as `anchorPoint`.
 *
 * Pre-rc1 shipped Menu (dist shell) no longer read `anchorPoint`: with
 * `anchor: null` it derived its rect from its own mount span, so every
 * context menu landed at the overlay mount point (sidebar top-left)
 * regardless of pointer position. Fix there: also pass `getAnchorRect`
 * derived from the same stored point; that Menu API positioned (and
 * viewport-clamped) the portal panel from that rect, while the legacy
 * `anchorPoint` prop stayed for older Menu APIs ignoring it.
 *
 * 0.3.0-rc.1 upstream implements the anchoring itself: MenuOverlay
 * already passes `anchorPoint:point`, and the rc1 primitives Menu
 * consumes it (its root span is fixed at that point and the portal
 * card is CSS-anchored to it). This patch therefore verifies that
 * upstream wiring in MenuOverlay and stands down (no-op) when present;
 * the `getAnchorRect` insertion remains for bundles whose Menu still
 * ignores `anchorPoint`, in both spaced-emit and rc1 minified forms.
 * All three trigger semantics above are preserved because they only
 * ever differed in how `point` was computed.
 */
import fs from 'node:fs'

const CONTEXT_MENU_MODULE = '@deepseek-ai/dsh-client-ui-context-menu'

const line = (tabs, text) => '\t'.repeat(tabs) + text
const joinLines = (...lines) => lines.join('\n')

const ANCHOR_FROM = joinLines(
  line(4, 'anchor: null,'),
  line(4, 'portal: true,'),
)
const ANCHOR_TO = joinLines(
  line(4, 'anchor: null,'),
  line(4, 'getAnchorRect: () => new DOMRect(point?.x ?? 0, point?.y ?? 0, 0, 0),'),
  line(4, 'portal: true,'),
)

// 0.3.0-rc.1 npm bundle: minified (no spaces/tabs, backtick strings).
// Same insertion, compact form, for a bundle whose Menu ignores the
// upstream `anchorPoint:point` wiring verified below.
const ANCHOR_MIN_FROM = 'anchor:null,portal:true,'
const ANCHOR_MIN_TO = 'anchor:null,getAnchorRect:()=>new DOMRect(point?.x??0,point?.y??0,0,0),portal:true,'

function replaceOnce(source, from, to, label) {
  const at = source.indexOf(from)
  if (at < 0) throw new Error(`DSH context-menu anchor patch: anchor missing for ${label}`)
  if (source.indexOf(from, at + from.length) >= 0) throw new Error(`DSH context-menu anchor patch: anchor not unique for ${label}`)
  return source.slice(0, at) + to + source.slice(at + from.length)
}

/**
 * Patch one copied DSH client bundle in place.
 *
 * @param module - scanPackages module record (`{ id, ... }`) or the module id string.
 * @param file - path of the copied `client.js` to rewrite.
 * @returns true when the file was changed, false when already patched or not the context-menu module.
 */
export function applyContextMenuAnchorPatch(module, file) {
  const id = typeof module === 'string' ? module : module?.id ?? module?.name ?? ''
  if (id !== CONTEXT_MENU_MODULE) return false
  const source = fs.readFileSync(file, 'utf8')
  if (!source.includes('function MenuOverlay(')) throw new Error('DSH context-menu anchor patch: MenuOverlay anchor missing')
  if (source.includes('new DOMRect(point')) return false
  // rc1 upstream: MenuOverlay hands the stored point to Menu as
  // `anchorPoint` and the rc1 Menu anchors its portal card to a span
  // fixed at that point. Verified no-op: inserting the now-dead
  // `getAnchorRect` prop would only clutter the props.
  const overlayAt = source.indexOf('function MenuOverlay(')
  const overlayProps = source.slice(overlayAt, overlayAt + 2048)
  if (overlayProps.includes('anchorPoint:point') || overlayProps.includes('anchorPoint: point')) return false
  const next = source.includes(ANCHOR_FROM)
    ? replaceOnce(source, ANCHOR_FROM, ANCHOR_TO, 'MenuOverlay getAnchorRect from stored point')
    : replaceOnce(source, ANCHOR_MIN_FROM, ANCHOR_MIN_TO, 'MenuOverlay getAnchorRect from stored point')
  fs.writeFileSync(file, next)
  return true
}

export default applyContextMenuAnchorPatch
