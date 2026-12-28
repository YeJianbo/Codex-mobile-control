// @cmc/huddle 右侧面板内联样式与局部作用域 CSS。
import type * as React from 'react';

export const styles: Record<string, React.CSSProperties> = {
  trigger: {
    fontSize: '12px', padding: '2px 6px', borderRadius: '6px', border: '1px solid transparent',
    background: 'transparent', cursor: 'pointer', color: 'inherit', whiteSpace: 'nowrap',
    display: 'flex', width: '100%', boxSizing: 'border-box', alignItems: 'center', justifyContent: 'flex-start', gap: '4px', textAlign: 'left',
  },
  dot: { width: '7px', height: '7px', borderRadius: '50%', background: '#3fb950', flex: 'none' },
  badge: {
    minWidth: '16px', padding: '0 4px', borderRadius: '8px', fontSize: '10px', lineHeight: '16px',
    background: 'var(--dsw-alias-fill-l2, rgba(128,128,128,.25))', color: 'inherit', textAlign: 'center',
  },
  rightShell: {
    width: '100%', height: '100%', minWidth: 0, boxSizing: 'border-box',
    display: 'flex', flexDirection: 'column', overflow: 'hidden',
    fontSize: '13px', lineHeight: '20px', color: 'inherit',
  },
  shell: {
    display: 'flex', flexDirection: 'column', flex: '1', minHeight: 0, height: '100%',
    fontSize: '13px', lineHeight: '20px',
  },
  topBar: {
    display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 16px', flexWrap: 'nowrap',
    overflow: 'hidden', minWidth: 0, boxSizing: 'border-box',
    borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))', flex: 'none',
  },
  viewTabs: {
    display: 'flex', gap: '20px', padding: '0 16px', flexWrap: 'wrap',
    borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))', flex: 'none', minWidth: 0,
  },
  menu: {
    position: 'absolute', right: 0, top: 'calc(100% + 4px)', zIndex: 30, minWidth: '148px',
    display: 'flex', flexDirection: 'column', gap: '4px', padding: '6px',
    borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))',
    background: 'var(--dsw-alias-fill-l1, Canvas)', boxShadow: '0 8px 24px rgba(0,0,0,.25)',
  },
  listPane: {
    flex: '0 1 auto', minHeight: 0, overflowY: 'auto', overflowX: 'hidden',
    padding: '8px 16px', boxSizing: 'border-box', minWidth: 0,
  },
  detailPane: {
    flex: '1 1 auto', minHeight: 0, minWidth: 0, overflowY: 'auto', overflowX: 'hidden',
    padding: '8px 16px 16px', boxSizing: 'border-box',
  },
  detailSection: {
    borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))',
    paddingTop: '8px', marginTop: '16px',
  },
  summary: { cursor: 'pointer', fontWeight: 600, fontSize: '13px' },
  filterRow: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '8px' },
  headTitle: { fontSize: '15px', fontWeight: 600, lineHeight: '20px', whiteSpace: 'nowrap', flex: 'none' },
  sectionTitle: { fontWeight: 600, margin: '16px 0 4px', fontSize: '12px' },
  // 工作行基底（源 subagent-management.css 的 .sa-task 卡片规格，色值走 DSH 主题变量）：
  // 其余视图（通信/工作流/监看/远程/待审批）的行按钮共用同一卡片形态。
  row: {
    display: 'block', width: '100%', textAlign: 'left', cursor: 'pointer',
    background: 'var(--dsw-alias-fill-l1, Canvas)', border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))',
    borderRadius: '12px', padding: '10px 12px', margin: '0 0 8px',
    color: 'inherit', fontSize: '13px', lineHeight: '20px', boxSizing: 'border-box',
  },
  rowSelected: { background: 'color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, Canvas))' },
  rowTitle: {
    flex: '1', minWidth: '0', overflowWrap: 'anywhere', fontWeight: 600,
  },
  rowMeta: { color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '12px', lineHeight: '18px', overflowWrap: 'anywhere' },
  rowMetaLine: {
    color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '12px', lineHeight: '18px', display: 'block',
    overflowWrap: 'anywhere',
  },
  statusDot: { width: '7px', height: '7px', borderRadius: '50%', flex: 'none', marginTop: '6px' },
  taskTitle: { fontSize: '14px', fontWeight: 600, lineHeight: '20px', margin: '4px 0 2px', overflowWrap: 'anywhere' },
  inlineButton: {
    fontSize: '11px', padding: '1px 2px', borderRadius: '4px', cursor: 'pointer', flex: 'none',
    border: '0', background: 'transparent', color: 'inherit', textAlign: 'left',
    maxWidth: '118px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  },
  note: { color: 'var(--dsw-alias-label-tertiary, inherit)', padding: '8px 2px' },
  error: { color: 'var(--dsw-alias-state-error-primary, #d1242f)', padding: '8px 2px' },
  smallButton: {
    fontSize: '12px', padding: '4px 8px', borderRadius: '6px', cursor: 'pointer',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))',
    background: 'transparent', color: 'inherit', flex: 'none', lineHeight: '18px',
  },
  iconButton: {
    fontSize: '12px', padding: '4px', borderRadius: '6px', cursor: 'pointer',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))',
    background: 'transparent', color: 'inherit', flex: 'none', lineHeight: '18px',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '28px', height: '28px', boxSizing: 'border-box',
  },
  input: {
    boxSizing: 'border-box', margin: '4px 0 8px', padding: '4px 8px', borderRadius: '6px',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))',
    background: 'transparent', color: 'inherit', fontSize: '13px', lineHeight: '20px', minWidth: 0,
  },
  barTrack: {
    height: '6px', borderRadius: '3px', flex: '1',
    background: 'var(--dsw-alias-fill-l2, rgba(128,128,128,.25))', overflow: 'hidden',
  },
  barFill: { height: '100%', background: '#3fb950' },
  // 磁贴基底（源 harness-tiles.css 的 .ht-tile：边框 + 圆角 + 分区内边距）。
  card: {
    padding: '14px 16px', borderRadius: '14px', minWidth: '0', overflowWrap: 'anywhere',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))',
    background: 'var(--dsw-alias-fill-l1, Canvas)',
  },
  panelGrid: {
    display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px',
  },
  pre: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '4px 0', fontSize: '13px', lineHeight: '20px' },
  tab: {
    fontSize: '13px', padding: '8px 2px 10px', borderRadius: '0', cursor: 'pointer',
    border: '0',
    background: 'transparent', color: 'inherit', whiteSpace: 'nowrap', lineHeight: '1.2', position: 'relative', flex: '0 0 auto',
  },
  tabActive: { color: 'var(--dsw-alias-state-info-primary, #2563eb)', fontWeight: 600 },
};

/**
 * 右侧面板样式（局部作用域，一律以 .cmc-huddle-right 为根，不引入外部/全局样式）：
 * 组件布局规格迁移自本机 25818 local-console dist —— subagent-management.css 的
 * .sa-tabs（标签导航：单行横滚、aria-selected 下划线、焦点内描边）、.sa-toolbar（工具条）、
 * .sa-task（工作行：标题/状态行/备注行）、.sa-task-state（状态徽章：颜色+形状双编码）、
 * .sa-empty（空状态）；harness-tiles.css 的 .ht-tile 头部标签（.ht-tag）、.ht-chip 胶囊、
 * 统一控件尺度与工作区网格节奏。来源实现的主色改映射 DSH 主题变量（浅/暗通用），
 * 原色值仅作变量缺失回退。容器宽度驱动列表/详情并列（≥720px）与窄栏单列（≥320px 设计下限）。
 */
export const RIGHT_PANEL_CSS = `
.cmc-huddle-right { container-type: inline-size; container-name: cmc-huddle-right; }
.cmc-huddle-right button, .cmc-huddle-right input, .cmc-huddle-right select { min-height: 24px; }
.cmc-huddle-right :focus-visible { outline: 2px solid var(--dsw-alias-state-info-primary, #2563eb); outline-offset: 2px; }
.cmc-huddle-right [hidden] { display: none !important; }
/* ---- 标签导航（源 .sa-tabs） ---- */
.cmc-huddle-tabs { display: flex; flex-wrap: wrap; gap: 20px; padding: 0 16px; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); flex: none; min-width: 0; }
.cmc-huddle-tabs > button { position: relative; flex: 0 0 auto; margin: 0; padding: 8px 2px 10px; border: 0; border-radius: 0; background: transparent; color: var(--dsw-alias-label-tertiary, inherit); font: inherit; font-size: 13px; line-height: 1.2; white-space: nowrap; cursor: pointer; }
.cmc-huddle-tabs > button:hover { color: var(--dsw-alias-state-info-primary, #2563eb); }
.cmc-huddle-tabs > button[aria-selected="true"] { color: var(--dsw-alias-state-info-primary, #2563eb); font-weight: 600; }
.cmc-huddle-tabs > button[aria-selected="true"]::after { content: ""; position: absolute; right: 0; bottom: -1px; left: 0; height: 2px; border-radius: 2px; background: currentColor; }
.cmc-huddle-tabs > button:focus-visible { outline-offset: -3px; border-radius: 4px; }
.cmc-huddle-git-file { display: block; width: 100%; text-align: left; background: transparent; border: 0; color: inherit; font: inherit; cursor: pointer; padding: 1px 2px; overflow-wrap: anywhere; }
.cmc-huddle-git-diff { max-height: 260px; overflow: auto; margin: 6px 0; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); border-radius: 8px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; line-height: 18px; }
.cmc-huddle-git-diff-line { white-space: pre-wrap; overflow-wrap: anywhere; padding: 0 8px; min-height: 18px; }
.cmc-huddle-git-diff-add { background: color-mix(in srgb, #238636 14%, transparent); }
.cmc-huddle-git-diff-del { background: color-mix(in srgb, #d1242f 14%, transparent); }
.cmc-huddle-git-diff-hunk { background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #2563eb) 12%, transparent); color: var(--dsw-alias-label-tertiary, inherit); font-weight: 600; }
.cmc-huddle-git-diff-meta { color: var(--dsw-alias-label-tertiary, inherit); font-weight: 600; }
/* ---- 列表/详情骨架（容器查询） ---- */
.cmc-huddle-md { display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; }
.cmc-huddle-md-list { border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); min-width: 0; }
.cmc-huddle-md-detail { display: none; min-width: 0; }
.cmc-huddle-contacts { display:grid; grid-template-columns:minmax(0,1fr); gap:9px; margin:12px 0; font-size:13px; line-height:1.55; }
.cmc-huddle-contact-title { display:flex; align-items:baseline; gap:6px; font-size:12px; flex-wrap:wrap; }
.cmc-huddle-contact-title strong { font-size:13px; overflow-wrap:anywhere; }
.cmc-huddle-contact-title span,.cmc-huddle-contact-title time { opacity:.7; }
.cmc-huddle-contact-title time { margin-left:auto; }
.cmc-huddle-contacts .cmc-huddle-work-note { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
.cmc-huddle-message { padding:10px 12px; margin-right:6%; border-radius:4px 14px 14px; background:var(--dsw-alias-fill-l2,rgba(128,128,128,.09)); }
.cmc-huddle-message.is-out { margin:0 0 0 6%; border-radius:14px 4px 14px 14px; background:color-mix(in srgb,var(--dsw-alias-state-info-primary,#3b82f6) 11%,transparent); }
.cmc-huddle-message .cmc-huddle-contact-title { margin-bottom:5px; align-items:center; flex-wrap:nowrap; }
.cmc-huddle-message .cmc-huddle-contact-title strong { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.cmc-huddle-message .cmc-huddle-contact-title span { flex-shrink:0; }
.cmc-huddle-message .cmc-huddle-contact-title .cmc-huddle-kind { margin-left:auto; padding:2px 7px; border-radius:999px; font-size:11px; line-height:15px; background:color-mix(in srgb,currentColor 8%,transparent); opacity:1; }
.cmc-huddle-console[data-cmc-huddle-detail-open="true"] .cmc-huddle-md-list { display: none; }
.cmc-huddle-console[data-cmc-huddle-detail-open="true"] .cmc-huddle-md-detail { display: block; }
.cmc-huddle-topbar-more-menu { min-width: 132px; }
/* ---- 工具条（源 .sa-toolbar） ---- */
.cmc-huddle-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; min-width: 0; }
/* ---- 分组：组头 + 标签（源 .ht-tile header / .ht-tag / .ht-chip） ---- */
.cmc-huddle-group-head { display: block; width: 100%; text-align: left; background: transparent; border: 0; color: inherit; font: inherit; cursor: pointer; padding: 6px 2px; margin: 0; box-sizing: border-box; }
.cmc-huddle-group-head:focus-visible { outline-offset: -2px; border-radius: 6px; }
.cmc-huddle-group-tags { display: flex; align-items: center; gap: 8px; min-width: 0; }
.cmc-huddle-tag { margin-left: auto; padding: 2px 8px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 999px; color: var(--dsw-alias-label-tertiary, inherit); font-size: 11px; white-space: nowrap; flex: none; }
.cmc-huddle-chip { padding: 2px 8px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-fill-l2, rgba(128,128,128,.18)) 60%, transparent); color: var(--dsw-alias-label-tertiary, inherit); font-size: 11px; white-space: nowrap; flex: none; }
/* ---- 工作行列表与工作卡（源 .sa-task + .harness-workspace-pane 工作区节奏） ---- */
.cmc-huddle-work-list { display: flex; flex-direction: column; gap: 8px; margin-top: 6px; min-width: 0; }
.cmc-huddle-group-members { min-width: 0; }
.cmc-huddle-work-card { display: block; width: 100%; text-align: left; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 12px; background: var(--dsw-alias-fill-l1, Canvas); color: inherit; font: inherit; font-size: 13px; line-height: 1.5; cursor: pointer; box-sizing: border-box; min-width: 0; }
.cmc-huddle-work-card:hover { background: color-mix(in srgb, var(--dsw-alias-fill-l2, rgba(128,128,128,.18)) 55%, var(--dsw-alias-fill-l1, transparent)); }
.cmc-huddle-work-card.is-selected { background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, transparent)); }
.cmc-huddle-work-title { display: block; margin: 0; font-size: 14px; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
.cmc-huddle-work-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; margin-top: 6px; min-width: 0; }
.cmc-huddle-work-progress { flex: 1 1 150px; min-width: 0; font-size: 12.5px; line-height: 1.5; overflow-wrap: anywhere; }
.cmc-huddle-work-time { flex: none; font-size: 12px; color: var(--dsw-alias-label-tertiary, inherit); font-variant-numeric: tabular-nums; white-space: nowrap; }
.cmc-huddle-work-note { display: block; margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, inherit); overflow-wrap: anywhere; }
/* ---- 状态徽章（源 .sa-task-state：颜色 + 形状双重编码） ---- */
.cmc-huddle-state { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border: 1px solid transparent; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #888) 14%, transparent); color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; white-space: nowrap; flex: none; }
.cmc-huddle-state::before { flex: none; font-weight: 700; line-height: 1; }
.cmc-huddle-state[data-state="running"]::before, .cmc-huddle-state[data-state="starting"]::before, .cmc-huddle-state[data-state="queued"]::before, .cmc-huddle-state[data-state="pending"]::before, .cmc-huddle-state[data-state="idle"]::before { content: ""; width: .5em; height: .5em; border-radius: 50%; background: currentColor; }
.cmc-huddle-state[data-state="running"], .cmc-huddle-state[data-state="completed"], .cmc-huddle-state[data-state="settled"] { color: var(--dsw-alias-state-success-primary, #238636); }
.cmc-huddle-state[data-state="completed"]::before, .cmc-huddle-state[data-state="settled"]::before { content: "✓"; }
.cmc-huddle-state[data-state="waiting_approval"], .cmc-huddle-state[data-state="waiting_lease"] { color: #855300; border-color: color-mix(in srgb, #855300 40%, transparent); background: color-mix(in srgb, #855300 10%, transparent); }
.cmc-huddle-state[data-state="waiting_approval"]::before, .cmc-huddle-state[data-state="waiting_lease"]::before { content: "!"; }
.cmc-huddle-state[data-state="failed"], .cmc-huddle-state[data-state="error"], .cmc-huddle-state[data-state="timeout"] { color: var(--dsw-alias-state-error-primary, #d1242f); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 40%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 8%, transparent); }
.cmc-huddle-state[data-state="failed"]::before, .cmc-huddle-state[data-state="error"]::before, .cmc-huddle-state[data-state="timeout"]::before { content: "×"; }
.cmc-huddle-state[data-state="interrupted"]::before, .cmc-huddle-state[data-state="cancelled"]::before, .cmc-huddle-state[data-state="canceled"]::before { content: "■"; }
.cmc-huddle-ended-summary { padding: 6px 8px; color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; cursor: pointer; }
/* ---- 代理视图切换（列表/看板/动态：紧凑分段，选中仍蓝色细下划线同色系） ---- */
.cmc-huddle-agents-segments { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; min-width: 0; }
.cmc-huddle-agents-segment { display: inline-flex; align-items: center; min-height: 24px; padding: 2px 10px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4)); border-radius: 999px; background: transparent; color: inherit; font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; flex: none; }
.cmc-huddle-agents-segment[aria-pressed="true"] { color: var(--dsw-alias-state-info-primary, #2563eb); border-color: color-mix(in srgb, var(--dsw-alias-state-info-primary, #2563eb) 45%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #2563eb) 12%, transparent); font-weight: 600; }
/* ---- 看板：板自身宽度驱动列数（宽栏三列、窄栏纵排），已结束列内历史折叠 ---- */
.cmc-huddle-board { container-type: inline-size; container-name: cmc-huddle-board; max-width: 1200px; min-width: 0; }
.cmc-huddle-board-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; align-items: start; min-width: 0; }
.cmc-huddle-board-col { min-width: 0; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); border-radius: 12px; padding: 10px; background: color-mix(in srgb, var(--dsw-alias-fill-l2, rgba(128,128,128,.18)) 35%, transparent); }
.cmc-huddle-board-col-title { display: block; font-weight: 600; font-size: 13px; margin: 2px 2px 8px; overflow-wrap: anywhere; }
.cmc-huddle-board-col summary.cmc-huddle-board-col-title { cursor: pointer; }
.cmc-huddle-board-cards { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; min-width: 0; }
@container cmc-huddle-board (min-width: 640px) {
  .cmc-huddle-board-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
/* ---- 动态：单列倒序流，宽度封顶便于扫读 ---- */
.cmc-huddle-activity-feed { display: flex; flex-direction: column; gap: 8px; max-width: 780px; min-width: 0; }
.cmc-huddle-activity-text { display: block; margin-top: 6px; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
/* ---- 空状态（源 .sa-empty） ---- */
.cmc-huddle-empty { padding: 32px 16px; color: var(--dsw-alias-label-tertiary, inherit); text-align: center; overflow-wrap: anywhere; }
@container cmc-huddle-right (max-width: 480px) {
  .cmc-huddle-running-count { display: none !important; }
  .cmc-huddle-topbar-pending { max-width: 96px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cmc-huddle-tabs { gap: 4px; justify-content:space-between; }
  .cmc-huddle-work-card { padding: 10px 12px; }
}
@container cmc-huddle-right (min-width: 720px) {
  .cmc-huddle-md { flex-direction: row; }
  .cmc-huddle-md-list { flex: 0 0 320px !important; border-bottom: 0; border-right: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); display: block !important; }
  .cmc-huddle-md-detail { flex: 1 1 auto; display: block !important; min-width: 0; }
  .cmc-huddle-console[data-cmc-huddle-agents-display="list"] .cmc-huddle-detail-back { display: none !important; }
  /* 看板/动态宽栏：列表占满（多列在板自身宽度内排布），未打开详情时不先占一半给详情；打开后详情固定 360px。 */
  .cmc-huddle-console[data-cmc-huddle-agents-display="board"] .cmc-huddle-md-list,
  .cmc-huddle-console[data-cmc-huddle-agents-display="activity"] .cmc-huddle-md-list { flex: 1 1 auto !important; border-right: 0; }
  .cmc-huddle-console[data-cmc-huddle-agents-display="board"] .cmc-huddle-md-detail,
  .cmc-huddle-console[data-cmc-huddle-agents-display="activity"] .cmc-huddle-md-detail { flex: 0 0 360px; }
  .cmc-huddle-console[data-cmc-huddle-agents-display="board"][data-cmc-huddle-detail-open="false"] .cmc-huddle-md-detail,
  .cmc-huddle-console[data-cmc-huddle-agents-display="activity"][data-cmc-huddle-detail-open="false"] .cmc-huddle-md-detail { display: none !important; }
}
@media (pointer: coarse) {
  .cmc-huddle-tabs > button { padding-right: 10px; padding-left: 10px; min-height: 44px; }
}
.cmc-huddle-right button:not(:disabled):active { opacity: 0.78; transition: opacity 100ms ease-out; }
@media (hover: hover) and (pointer: fine) {
  .cmc-huddle-right button:not(:disabled):hover { filter: brightness(0.96); }
}
@media (prefers-reduced-motion: reduce) {
  .cmc-huddle-right *, .cmc-huddle-right *::before, .cmc-huddle-right *::after {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
@media (forced-colors: active) {
  .cmc-huddle-work-card, .cmc-huddle-tag, .cmc-huddle-chip, .cmc-huddle-state { border: 1px solid CanvasText; }
  .cmc-huddle-tabs > button[aria-selected="true"] { text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 6px; }
  .cmc-huddle-tabs > button[aria-selected="true"]::after { background: Highlight; }
  .cmc-huddle-right :focus-visible { outline-color: Highlight; }
}
`;
