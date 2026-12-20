/**
 * Presentational primitives replacing @deepseek-ai/dsh-client-ui-primitives
 * for the desktop gateway chat. Markup follows the upstream components'
 * contracts (class names from the copied DisclosureRow.module.css); icons
 * are simple stroke glyphs in the same sizes the call sites request.
 */
import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import css from '../vendor/chat/DisclosureRow.module.css'

type IconProps = { size?: number; className?: string }

function Svg({ size = 16, className, children }: IconProps & { children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      {children}
    </svg>
  )
}

export const IconThinkOutlineRegular = (p: IconProps) => (
  <Svg {...p}><path d="M12 3l1.9 4.7L18.5 9.5l-4.6 1.8L12 16l-1.9-4.7L5.5 9.5l4.6-1.8z" /><path d="M18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" /></Svg>
)
export const IconSparkleRegular = (p: IconProps) => (
  <Svg {...p}><path d="M12 3l1.9 4.7L18.5 9.5l-4.6 1.8L12 16l-1.9-4.7L5.5 9.5l4.6-1.8z" /></Svg>
)
export const IconChevronDownOutlineRegular = (p: IconProps) => (
  <Svg {...p}><path d="m6 9 6 6 6-6" /></Svg>
)
export const IconChevronUpOutlineRegular = (p: IconProps) => (
  <Svg {...p}><path d="m6 15 6-6 6 6" /></Svg>
)
export const IconChevronRightOutlineRegular = (p: IconProps) => (
  <Svg {...p}><path d="m9 6 6 6-6 6" /></Svg>
)
export const IconBrowseOutlineRegular = (p: IconProps) => (
  <Svg {...p}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></Svg>
)
export const IconSearchOutlineRegular = (p: IconProps) => (
  <Svg {...p}><circle cx={11} cy={11} r={7} /><path d="m20 20-3.5-3.5" /></Svg>
)
export const IconEditOutlineRegular = (p: IconProps) => (
  <Svg {...p}><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z" /></Svg>
)
export const IconApiOutlineRegular = (p: IconProps) => (
  <Svg {...p}><rect x={3} y={4} width={18} height={16} rx={2} /><path d="m7 9 3 3-3 3M12 15h5" /></Svg>
)
export const IconCodeOutlineRegular = (p: IconProps) => (
  <Svg {...p}><path d="m8 8-4 4 4 4M16 8l4 4-4 4" /></Svg>
)
export const IconGlobeOutlineRegular = (p: IconProps) => (
  <Svg {...p}><circle cx={12} cy={12} r={9} /><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z" /></Svg>
)
export const IconAgentPresetOutlineRegular = (p: IconProps) => (
  <Svg {...p}><rect x={5} y={8} width={14} height={11} rx={2} /><path d="M12 8V4M8 4h8" /><circle cx={9.5} cy={13.5} r={0.6} fill="currentColor" /><circle cx={14.5} cy={13.5} r={0.6} fill="currentColor" /></Svg>
)
export const IconPlanOutlineRegular = (p: IconProps) => (
  <Svg {...p}><path d="M9 6h11M9 12h11M9 18h11M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2" /></Svg>
)
export const IconQuestionOutlineRegular = (p: IconProps) => (
  <Svg {...p}><circle cx={12} cy={12} r={9} /><path d="M9.5 9.5A2.5 2.5 0 1 1 12 12.5V14" /><circle cx={12} cy={17} r={0.6} fill="currentColor" /></Svg>
)
export const IconContextInjectionOutlineRegular = (p: IconProps) => (
  <Svg {...p}><path d="M13 2 4.5 13.5H11L9.5 22 19 10h-6.5z" /></Svg>
)
export const IconBranchOutlineRegular = (p: IconProps) => (
  <Svg {...p}><circle cx={6} cy={6} r={2.5} /><circle cx={6} cy={18} r={2.5} /><circle cx={18} cy={8} r={2.5} /><path d="M6 8.5v7M18 10.5c0 3.5-5 4-8.5 4.5" /></Svg>
)
export const IconCheckOutlineRegular = (p: IconProps) => (
  <Svg {...p}><path d="m4 12.5 5 5L20 6.5" /></Svg>
)
export const IconCopyOutlineRegular = (p: IconProps) => (
  <Svg {...p}><rect x={9} y={9} width={12} height={12} rx={2} /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></Svg>
)
export function ReferenceIconRegular({ kind, size = 14, className }: { kind?: string; size?: number; className?: string }) {
  return kind === 'session'
    ? <Svg size={size} className={className}><path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5c-1.5 0-3-.4-4.2-1L3 20l1.1-5.1A8.5 8.5 0 1 1 21 11.5z" /></Svg>
    : <Svg size={size} className={className}><path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.7 1.7" /><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1.7-1.7" /></Svg>
}

export function TextShimmer({ active = true, className, children }: { active?: boolean; className?: string; children?: ReactNode }) {
  return <span className={`dsh-shimmer${active ? ' dsh-shimmer-active' : ''}${className ? ' ' + className : ''}`}>{children}</span>
}

export function StateDot({ state, className }: { state?: string; className?: string }) {
  return <span className={`dsh-state-dot${className ? ' ' + className : ''}`} data-state={state} aria-hidden="true" />
}

export function JsonBlock({ label, payload, truncatedLabel }: { label: string; payload: unknown; truncatedLabel?: (total: number) => string }) {
  const text = (() => { try { return typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) } catch { return String(payload) } })()
  const shown = text.length > 6000 ? text.slice(0, 6000) : text
  return (
    <details className="dsh-jsonblock">
      <summary>{label}</summary>
      <pre>{shown}</pre>
      {text.length > 6000 && <div className="dsh-jsonblock-note">{truncatedLabel ? truncatedLabel(text.length) : ''}</div>}
    </details>
  )
}

export function MarkdownText({ text, streaming }: { text: string; streaming?: boolean; labels?: unknown; fileMentions?: unknown; pathImages?: unknown; textInteractionSource?: boolean }) {
  const html = useMemo(() => {
    const raw = marked.parse(text || '', { breaks: true })
    return DOMPurify.sanitize(typeof raw === 'string' ? raw : '')
  }, [text])
  return <div className="dsh-md" data-streaming={streaming || undefined} dangerouslySetInnerHTML={{ __html: html }} />
}

export function UserMessageBubble({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) {
  return <div className="dsh-user-bubble" {...(rest as Record<string, unknown>)}>{children}</div>
}

export function fileExtension(name: string): string {
  const at = String(name || '').lastIndexOf('.')
  return at >= 0 ? String(name).slice(at + 1).toLowerCase() : ''
}

export function fileSizeText(bytes: unknown): string {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export function FileTypeIcon({ path, className }: { path: string; className?: string }) {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}
      strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M6 2h9l5 5v15H6z" /><path d="M14 2v6h6" />
    </svg>
  )
}

export function Tooltip({ label, children }: { label?: string; side?: string; openOnClick?: boolean; children?: ReactNode }) {
  return <span className="dsh-tooltip" title={label}>{children}</span>
}

export function useClipboardCopy(text: string) {
  const [copied, setCopied] = useState(false)
  const onCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch { /* clipboard unavailable in this context */ }
  }, [text])
  return { copied, onCopy }
}

export function DisclosureRow({
  className, rowClassName, leadingClassName, titleClassName, chevronClassName,
  icon, title, running, open, expandable, expandOnRowClick, onToggle,
  collapsedContent, keepContentWhenOpen, accessory, children,
}: {
  className?: string
  rowClassName?: string
  leadingClassName?: string
  titleClassName?: string
  chevronClassName?: string
  icon?: ReactNode
  title?: ReactNode
  running?: boolean
  open?: boolean
  expandable?: boolean
  expandOnRowClick?: boolean
  onToggle?: () => void
  collapsedContent?: ReactNode
  keepContentWhenOpen?: boolean
  accessory?: ReactNode
  children?: ReactNode
}) {
  const showChildren = open || keepContentWhenOpen
  return (
    <div className={`${css.root}${className ? ' ' + className : ''}`}>
      <div className={css.header} data-has-accessory={accessory ? '' : undefined}>
        <div
          className={rowClassName || css.row}
          data-expandable={expandable || undefined}
          data-running={running || undefined}
          onClick={expandOnRowClick && expandable ? () => onToggle?.() : undefined}
        >
          <span className={`${leadingClassName || css.leading} ${expandable ? css.leading : ''}`}>
            <span className={css.iconIdle}>{icon}</span>
            {expandable && (
              <span className={chevronClassName ? `${css.chevronHover} ${chevronClassName}` : css.chevronHover} aria-hidden="true">
                {open ? <IconChevronUpOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
              </span>
            )}
          </span>
          <span className={titleClassName || css.title}>{title}</span>
          {!open && collapsedContent}
        </div>
        {accessory}
      </div>
      {showChildren && <div hidden={!open}>{children}</div>}
    </div>
  )
}
