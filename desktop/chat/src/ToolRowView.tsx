/**
 * Tool row built on the upstream ToolRow stylesheet and the vendored
 * upstream tool model (classifyTool/deriveSummary/formatToolBody from
 * server/vendor chat-model.ts, copied to vendor/chat-model.ts). The
 * upstream ToolRow.tsx itself lives in ui-tool and is not copied in this
 * slice; see vendor/SOURCE.json.
 */
import { useState, type ReactNode } from 'react'
import {
  IconApiOutlineRegular, IconBrowseOutlineRegular, IconCodeOutlineRegular, IconEditOutlineRegular,
  IconGlobeOutlineRegular, IconSearchOutlineRegular, IconSparkleRegular, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { classifyTool, deriveSummary, formatToolBody, type ToolRowVariant } from '../vendor/chat-model.ts'
import css from '../vendor/chat/ToolRow.module.css'

const VARIANT_ICONS: Record<ToolRowVariant, ReactNode> = {
  bash: <IconApiOutlineRegular size={14} />,
  read: <IconBrowseOutlineRegular size={14} />,
  search: <IconSearchOutlineRegular size={14} />,
  write: <IconEditOutlineRegular size={14} />,
  edit: <IconEditOutlineRegular size={14} />,
  code: <IconCodeOutlineRegular size={14} />,
  others: <IconSparkleRegular size={14} />,
}
const VARIANT_TITLES: Record<ToolRowVariant, string> = {
  bash: '运行命令', read: '读取', search: '搜索', write: '写入', edit: '编辑', code: '运行代码', others: '工具',
}

export type ToolNodeView = {
  id: string
  name: string
  argsText: string
  outputText: string
  status: 'preparing' | 'running' | 'ok' | 'error' | 'stopped'
  durationMs?: number
}

export function ToolRowView({ node }: { node: ToolNodeView }) {
  const [open, setOpen] = useState(false)
  const variant = classifyTool(node.name)
  const title = variant === 'others' ? node.name : VARIANT_TITLES[variant]
  const summary = deriveSummary(variant, node.argsText)
  const body = formatToolBody(variant, node.argsText)
  const state = node.status === 'preparing' ? 'preparing' : node.status
  return (
    <div className={css.root} data-tool={node.name} data-state={node.status}>
      <button type="button" className={css.row} aria-expanded={open}
        onClick={(event) => { event.currentTarget.focus(); setOpen(v => !v) }}>
        <span className={css.leading}>{VARIANT_ICONS[variant]}</span>
        <span className={css.title}>{title}</span>
        <span className={css.sep} aria-hidden />
        <span className={node.status === 'error' ? css.errorSummary : node.status === 'stopped' ? css.stoppedSummary : css.summary}>
          {summary}
        </span>
        <StateDot state={state} />
      </button>
      {open && (
        <div className={css.bodyWrap}>
          {body != null && (
            <div className={css.ioCard}>
              <div className={css.ioLabel}>输入</div>
              <pre className={css.ioText}>{body}</pre>
            </div>
          )}
          {node.outputText !== '' && (
            <div className={css.ioCard}>
              <div className={css.ioDivider} />
              <div className={css.ioLabel}>输出{node.durationMs != null ? ` · ${node.durationMs}ms` : ''}</div>
              <pre className={css.ioText} data-error={node.status === 'error' || undefined}>{node.outputText}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function toolVariantIcon(variant: ToolRowVariant): ReactNode {
  return VARIANT_ICONS[variant]
}

export function GlobeIcon() { return <IconGlobeOutlineRegular size={14} /> }
