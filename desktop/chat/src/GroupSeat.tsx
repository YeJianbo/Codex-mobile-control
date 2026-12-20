/**
 * Adapted from upstream ChatGroupSeat.tsx (MIT, deepseek-ai/deepseek-harness
 * @ fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159): the header title logic,
 * live-title stabilization, process icons and body scroll/fade behavior are
 * upstream; the host selector hooks (useChatGroup/usePresentation/useStore/
 * useGroupAction) are replaced with plain props because the full ChatFlow
 * slot contract stays coupled to the DSH host store. See vendor/SOURCE.json.
 */
import { memo, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  IconAgentPresetOutlineRegular, IconApiOutlineRegular, IconBrowseOutlineRegular, IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular, IconCodeOutlineRegular, IconContextInjectionOutlineRegular, IconEditOutlineRegular,
  IconGlobeOutlineRegular, IconPlanOutlineRegular, IconQuestionOutlineRegular, IconSearchOutlineRegular, IconSparkleRegular,
  IconThinkOutlineRegular, TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { processTitle } from '../vendor/chat/step-process.ts'
import { useProcessScroll } from '../vendor/chat/use-process-scroll.ts'
import css from '../vendor/chat/ChatGroupSeat.module.css'

export type GroupSummaryData = {
  closed: boolean
  turn?: string
  summary: {
    counts: { kind: string }[]
    running?: string
    runningDetail?: string
    preparing?: boolean
  }
}

type Translate = (key: string, params?: Record<string, unknown>) => string
type Activity = string
const PROCESS_TITLE_MINIMUM_MS = 150

type LiveProcessTitle = { readonly activity: Activity; readonly detail: string; readonly preparing: boolean }

const PROCESS_ICONS: Record<string, ReactNode> = {
  thinking: <IconThinkOutlineRegular />,
  read: <IconBrowseOutlineRegular size={14} />,
  readImage: <IconBrowseOutlineRegular size={14} />,
  search: <IconSearchOutlineRegular size={14} />,
  edit: <IconEditOutlineRegular size={14} />,
  write: <IconEditOutlineRegular size={14} />,
  commands: <IconApiOutlineRegular />,
  code: <IconCodeOutlineRegular size={14} />,
  webSearch: <IconGlobeOutlineRegular />,
  webFetch: <IconBrowseOutlineRegular size={14} />,
  subagents: <IconAgentPresetOutlineRegular size={14} />,
  plan: <IconPlanOutlineRegular />,
  questions: <IconQuestionOutlineRegular />,
  tools: <IconSparkleRegular size={14} />,
  context: <IconContextInjectionOutlineRegular size={14} />,
}

function sameLiveProcessTitle(left: LiveProcessTitle, right: LiveProcessTitle): boolean {
  return left.activity === right.activity && left.detail === right.detail && left.preparing === right.preparing
}

function useStableLiveProcessTitle(desired: LiveProcessTitle, active: boolean): LiveProcessTitle {
  const [displayed, setDisplayed] = useState(desired)
  const displayedRef = useRef(displayed)
  const desiredRef = useRef(desired)
  const displayedAtRef = useRef(Date.now())
  useEffect(() => {
    desiredRef.current = desired
    if (!active || sameLiveProcessTitle(displayedRef.current, desired)) return
    const remaining = PROCESS_TITLE_MINIMUM_MS - (Date.now() - displayedAtRef.current)
    const commit = (): void => {
      const next = desiredRef.current
      displayedRef.current = next
      displayedAtRef.current = Date.now()
      setDisplayed(next)
    }
    if (remaining <= 0) { commit(); return }
    const timer = setTimeout(commit, remaining)
    return () => { clearTimeout(timer) }
  }, [active, desired.activity, desired.detail, desired.preparing])
  return active ? displayed : desired
}

export const GroupSeat = memo(function GroupSeat({ data, open, onToggle, t, children }: {
  data: GroupSummaryData
  open: boolean
  onToggle: () => void
  t: Translate
  children: ReactNode
}) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const bodyId = useId()
  const { edges, events, initialize } = useProcessScroll(bodyRef, contentRef, open, true)
  const live = useStableLiveProcessTitle({
    activity: data.summary.running ?? 'thinking',
    detail: data.summary.runningDetail ?? '',
    preparing: data.summary.preparing === true,
  }, !data.closed)
  const label = data.closed ? processTitle(data.summary as never, t)
    : live.preparing ? t(`message.stepProcess.prepare.${live.activity === 'thinking' ? 'tools' : live.activity}`)
      : t(`message.stepProcess.${live.activity}`)
  const detail = !data.closed ? live.detail : ''
  const title = detail === '' ? label : `${label}${t('message.turnProcess.separator')}${detail}`
  const activity = data.closed ? data.summary.counts[0]?.kind ?? 'thinking' : live.activity
  const toggle = useCallback(() => {
    if (!open) initialize(data.closed ? 'top' : 'bottom')
    onToggle()
  }, [closedSafe(data), initialize, onToggle, open])
  const classes = [css.body, edges.canScrollUp ? css.fadeTop : '', edges.canScrollDown ? css.fadeBottom : '']
  return (
    <div className={css.root} data-step-process data-group-expanded-mode="true">
      <div>
        <button type="button" className={css.title} aria-expanded={open} aria-controls={bodyId}
          data-process-activity={activity} onClick={(event) => { event.currentTarget.focus(); toggle() }}>
          <span className={css.leading} aria-hidden="true">
            <span className={css.activityIcon} data-step-process-icon>{PROCESS_ICONS[activity] ?? PROCESS_ICONS.tools}</span>
            <span className={css.chevron} data-step-process-chevron>
              {open ? <IconChevronUpOutlineRegular /> : <IconChevronDownOutlineRegular />}
            </span>
          </span>
          <TextShimmer active={!data.closed}>
            <TextShimmer className={css.label}>{title}</TextShimmer>
          </TextShimmer>
        </button>
      </div>
      <div ref={bodyRef} id={bodyId} className={classes.join(' ')} data-step-process-body
        data-scroll-up={edges.canScrollUp || undefined} data-scroll-down={edges.canScrollDown || undefined}
        {...events}>
        <div ref={contentRef} className={css.content} data-step-process-content>
          {children}
        </div>
      </div>
    </div>
  )
})

function closedSafe(data: GroupSummaryData): boolean { return data.closed }
