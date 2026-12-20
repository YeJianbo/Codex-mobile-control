// Workflow run graph — a standalone, dependency-light renderer for the
// local-console workflow run view.
//
// Contract (see the handover notes in README):
//   mountWorkflowRunGraph(host, {
//     nodes: [{id, title, model, status, activity}],
//     dependencies: [{from, to}],   // real directed dependency edges only
//     sequence: [nodeId, ...],      // explicit order for the old sequential runner
//     messages: [{id, from, to, text, replyTo, createdAt}],
//     selectedNodeId,
//     onSelectNode(rawNode, context),
//     onOpenMessages({from, to, messages}, context),
//     renderMessageHtml(text) -> sanitized HTML string, optional; when the
//       host supplies it, message bodies render as Markdown like chat
//       messages. The graph itself stays dependency-light and never parses
//       Markdown (nor trusts raw HTML) on its own.
//   })
//
// `sequence` is an explicitly supplied list; it is turned into consecutive
// dependencies for the legacy sequential workflow. Nothing is inferred from
// node order, and message edges never enter the DAG.
//
// The returned handle exposes update(), setSelectedNode(), fit(), zoomIn(),
// zoomOut(), refreshLayout(), getLayout() and destroy(). Selection also emits
// a bubbling `workflow-node-select` CustomEvent; message disclosure emits
// `workflow-message-open`. Both carry the original raw records.
//
// Layout consumes dependencies (plus an explicit sequence) and nothing else.
// Message edges never enter the DAG: bidirectional conversations and missing
// records cannot invent order. Progress-only updates reuse the existing
// layout and only repaint the changed node text/status.
//
// @dagrejs/dagre is MIT-licensed; its package license ships with the dependency.
import dagre from '@dagrejs/dagre';

/*!
 * Graph layout dependencies
 * @dagrejs/dagre 3.1.4, @dagrejs/graphlib 4.0.8
 * Copyright (c) 2012-2014 Chris Pettitt
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const AUTO_VERTICAL_WIDTH = 620;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2.5;
const instances = new WeakMap();
let instanceSeq = 0;

const STATUS_META = {
  completed: {label: '已完成', tone: 'completed'},
  done: {label: '已完成', tone: 'completed'},
  settled: {label: '已完成', tone: 'completed'},
  success: {label: '已完成', tone: 'completed'},
  succeeded: {label: '已完成', tone: 'completed'},
  running: {label: '执行中', tone: 'running'},
  starting: {label: '启动中', tone: 'running'},
  waiting_approval: {label: '等待确认', tone: 'running'},
  waiting: {label: '等待中', tone: 'running'},
  queued: {label: '排队中', tone: 'pending'},
  pending: {label: '待执行', tone: 'pending'},
  idle: {label: '空闲', tone: 'pending'},
  submitted: {label: '已提交', tone: 'pending'},
  accepted: {label: '已受理', tone: 'pending'},
  uncertain: {label: '待确认', tone: 'pending'},
  unknown: {label: '状态未知', tone: 'pending'},
  failed: {label: '失败', tone: 'failed'},
  errored: {label: '失败', tone: 'failed'},
  error: {label: '执行失败', tone: 'failed'},
  interrupted: {label: '已中断', tone: 'failed'},
  stopped: {label: '已停止', tone: 'stopped'},
  cancelled: {label: '已取消', tone: 'stopped'},
  canceled: {label: '已取消', tone: 'stopped'},
  skipped: {label: '未执行', tone: 'stopped'},
};

const DEFAULT_EMPTY_MESSAGE = '这次运行还没有可显示的步骤';

function textOf(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function statusPresentation(rawStatus) {
  const key = textOf(rawStatus) || 'pending';
  const known = STATUS_META[key];
  return {
    key,
    label: known?.label || key,
    tone: known?.tone || 'pending',
  };
}

function nodeMetrics(width) {
  if (width > 0 && width < 340) return {width: 148, height: 112};
  if (width > 0 && width < 470) return {width: 160, height: 112};
  if (width > 0 && width < 760) return {width: 184, height: 108};
  return {width: 218, height: 108};
}

function resolveDirection(requested, width) {
  if (requested === 'LR' || requested === 'TB') return requested;
  return width > 0 && width < AUTO_VERTICAL_WIDTH ? 'TB' : 'LR';
}

function formatTime(value) {
  const raw = textOf(value);
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatCount(count, unit) {
  return `${count} ${unit}`;
}

function setAttrs(element, attrs) {
  for (const [key, value] of Object.entries(attrs)) {
    element.setAttribute(key, String(value));
  }
  return element;
}

function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function makeSvg(tag, attrs = {}) {
  return setAttrs(document.createElementNS(SVG_NS, tag), attrs);
}

function rounded(value) {
  return Math.round(value * 100) / 100;
}

function summarize(value, max = 80) {
  const flat = textOf(value).replace(/\s+/g, ' ');
  if (!flat) return '';
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function directionGlyph(dx, dy) {
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? '→' : '←';
  return dy >= 0 ? '↓' : '↑';
}

function normalizeNodes(input, warnings) {
  const seen = new Set();
  const normalized = [];
  asArray(input).forEach((node, index) => {
    if (!node || typeof node !== 'object') {
      warnings.push(`忽略第 ${index + 1} 个节点：不是对象`);
      return;
    }
    const id = textOf(node.id ?? node.nodeId);
    if (!id) {
      warnings.push(`忽略第 ${index + 1} 个节点：缺少稳定 ID`);
      return;
    }
    if (seen.has(id)) {
      warnings.push(`忽略重复节点 ${id}`);
      return;
    }
    seen.add(id);
    normalized.push({
      id,
      title: textOf(node.title) || '未命名步骤',
      model: textOf(node.model) || '未提供模型',
      status: textOf(node.status) || 'pending',
      activity: textOf(node.activity),
      raw: node,
    });
  });
  return normalized;
}

function dependencyKey(from, to) {
  return `${from}\u0000${to}`;
}

function normalizeDependencies(input, nodeIds, warnings, label = '依赖边') {
  const seen = new Set();
  const edges = [];
  asArray(input).forEach((edge, index) => {
    if (!edge || typeof edge !== 'object') {
      warnings.push(`忽略第 ${index + 1} 条${label}：不是对象`);
      return;
    }
    const from = textOf(edge.from);
    const to = textOf(edge.to);
    if (!from || !to) {
      warnings.push(`忽略第 ${index + 1} 条${label}：缺少 from/to`);
      return;
    }
    if (!nodeIds.has(from) || !nodeIds.has(to)) {
      warnings.push(`忽略${label} ${from} → ${to}：端点不在本次节点中`);
      return;
    }
    if (from === to) {
      warnings.push(`忽略${label} ${from} → ${from}：自环`);
      return;
    }
    const key = dependencyKey(from, to);
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({from, to});
  });
  return edges;
}

function sequenceDependencies(sequence, nodeIds, warnings) {
  const ids = asArray(sequence).map(textOf).filter(Boolean);
  const edges = [];
  for (let index = 1; index < ids.length; index += 1) {
    const from = ids[index - 1];
    const to = ids[index];
    if (!nodeIds.has(from) || !nodeIds.has(to)) {
      warnings.push(`忽略顺序依赖 ${from} → ${to}：端点不在本次节点中`);
      continue;
    }
    if (from === to) continue;
    edges.push({from, to});
  }
  return edges;
}

function normalizeMessages(input, nodeIds, warnings) {
  const messages = [];
  asArray(input).forEach((message, index) => {
    if (!message || typeof message !== 'object') {
      warnings.push(`忽略第 ${index + 1} 条消息：不是对象`);
      return;
    }
    const from = textOf(message.from ?? message.sender);
    const to = textOf(message.to ?? message.receiver);
    if (!from || !to) {
      warnings.push(`忽略第 ${index + 1} 条消息：缺少发送者或接收者`);
      return;
    }
    if (!nodeIds.has(from) || !nodeIds.has(to)) {
      warnings.push(`忽略消息 ${from} → ${to}：端点不在本次节点中`);
      return;
    }
    if (from === to) return;
    messages.push({
      id: textOf(message.id ?? message.messageId),
      from,
      to,
      text: textOf(message.text ?? message.content ?? message.summary),
      replyTo: textOf(message.replyTo ?? message.replyToId ?? message.replyToMessageId),
      createdAt: textOf(message.createdAt ?? message.at),
      raw: message,
      index,
    });
  });
  return messages;
}

function groupMessages(messages, nodesById) {
  const groups = [];
  const byKey = new Map();
  for (const message of messages) {
    const key = dependencyKey(message.from, message.to);
    let group = byKey.get(key);
    if (!group) {
      group = {
        key,
        from: message.from,
        to: message.to,
        fromTitle: nodesById.get(message.from)?.title || message.from,
        toTitle: nodesById.get(message.to)?.title || message.to,
        messages: [],
      };
      byKey.set(key, group);
      groups.push(group);
    }
    group.messages.push(message);
  }
  for (const group of groups) {
    const first = group.messages[0];
    group.label = group.messages.length > 1
      ? `${group.messages.length} 条消息`
      : summarize(first.text) || '1 条消息';
    group.accessibleLabel = group.messages.length > 1
      ? `消息：${group.fromTitle} 到 ${group.toTitle}，${group.messages.length} 条，查看详情`
      : `消息：${group.fromTitle} 到 ${group.toTitle}，${group.label}，查看详情`;
  }
  return groups;
}

function dagreLayout(nodes, dependencies, direction, metrics, compact) {
  const margin = compact ? 10 : 26;
  const marginY = compact ? 10 : 24;
  const scenePadding = compact ? 10 : 26;
  const graph = new dagre.graphlib.Graph({directed: true});
  graph.setGraph({
    rankdir: direction,
    ranker: 'network-simplex',
    nodesep: compact ? 16 : (direction === 'LR' ? 30 : 26),
    ranksep: compact ? 38 : (direction === 'LR' ? 58 : 46),
    marginx: margin,
    marginy: marginY,
  });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const node of nodes) {
    graph.setNode(node.id, {width: metrics.width, height: metrics.height});
  }
  for (const edge of dependencies) {
    graph.setEdge(edge.from, edge.to);
  }
  dagre.layout(graph);
  const graphInfo = graph.graph() || {};
  let width = Number(graphInfo.width) || 0;
  let height = Number(graphInfo.height) || 0;
  const positions = new Map();
  for (const node of nodes) {
    const point = graph.node(node.id);
    if (!point) continue;
    positions.set(node.id, {
      x: point.x + scenePadding,
      y: point.y + scenePadding,
      width: metrics.width,
      height: metrics.height,
    });
    width = Math.max(width, point.x + metrics.width / 2 + scenePadding);
    height = Math.max(height, point.y + metrics.height / 2 + scenePadding);
  }
  return {
    direction,
    compact,
    width: width + scenePadding,
    height: height + scenePadding,
    metrics: {...metrics},
    positions,
  };
}

function orthogonalPath(source, target, horizontal) {
  const {x: sx, y: sy} = source;
  const {x: tx, y: ty} = target;
  const bend = 11;
  if (horizontal) {
    if (Math.abs(ty - sy) < 0.5) return `M${rounded(sx)} ${rounded(sy)}H${rounded(tx)}`;
    if (Math.abs(tx - sx) < 0.5) return `M${rounded(sx)} ${rounded(sy)}V${rounded(ty)}`;
    const midX = (sx + tx) / 2;
    const dirX = tx >= sx ? 1 : -1;
    const dirY = ty >= sy ? 1 : -1;
    const radius = Math.min(bend, Math.abs(tx - sx) / 2, Math.abs(ty - sy) / 2);
    return `M${rounded(sx)} ${rounded(sy)}H${rounded(midX - dirX * radius)}`
      + `Q${rounded(midX)} ${rounded(sy)} ${rounded(midX)} ${rounded(sy + dirY * radius)}`
      + `V${rounded(ty - dirY * radius)}`
      + `Q${rounded(midX)} ${rounded(ty)} ${rounded(midX + dirX * radius)} ${rounded(ty)}`
      + `H${rounded(tx)}`;
  }
  if (Math.abs(tx - sx) < 0.5) return `M${rounded(sx)} ${rounded(sy)}V${rounded(ty)}`;
  if (Math.abs(ty - sy) < 0.5) return `M${rounded(sx)} ${rounded(sy)}H${rounded(tx)}`;
  const midY = (sy + ty) / 2;
  const dirX = tx >= sx ? 1 : -1;
  const dirY = ty >= sy ? 1 : -1;
  const radius = Math.min(bend, Math.abs(tx - sx) / 2, Math.abs(ty - sy) / 2);
  return `M${rounded(sx)} ${rounded(sy)}V${rounded(midY - dirY * radius)}`
    + `Q${rounded(sx)} ${rounded(midY)} ${rounded(sx + dirX * radius)} ${rounded(midY)}`
    + `H${rounded(tx - dirX * radius)}`
    + `Q${rounded(tx)} ${rounded(midY)} ${rounded(tx)} ${rounded(midY + dirY * radius)}`
    + `V${rounded(ty)}`;
}

function dependencyPoints(sourceNode, targetNode, direction, metrics) {
  if (direction === 'LR') {
    const forward = targetNode.x >= sourceNode.x;
    const outX = forward ? metrics.width / 2 : -metrics.width / 2;
    const inX = forward ? -metrics.width / 2 - 2 : metrics.width / 2 + 2;
    return {
      source: {x: sourceNode.x + outX, y: sourceNode.y},
      target: {x: targetNode.x + inX, y: targetNode.y},
      horizontal: true,
    };
  }
  const forward = targetNode.y >= sourceNode.y;
  const outY = forward ? metrics.height / 2 : -metrics.height / 2;
  const inY = forward ? -metrics.height / 2 - 2 : metrics.height / 2 + 2;
  return {
    source: {x: sourceNode.x, y: sourceNode.y + outY},
    target: {x: targetNode.x, y: targetNode.y + inY},
    horizontal: false,
  };
}

function boundaryPoint(node, ux, uy) {
  const halfW = node.width / 2;
  const halfH = node.height / 2;
  const xScale = Math.abs(ux) < 0.0001 ? Infinity : halfW / Math.abs(ux);
  const yScale = Math.abs(uy) < 0.0001 ? Infinity : halfH / Math.abs(uy);
  const scale = Math.min(xScale, yScale);
  return {x: node.x + ux * scale, y: node.y + uy * scale};
}

function messageCurve(sourceNode, targetNode, bow) {
  const dx = targetNode.x - sourceNode.x;
  const dy = targetNode.y - sourceNode.y;
  const length = Math.hypot(dx, dy);
  if (length < 0.5) return null;
  const ux = dx / length;
  const uy = dy / length;
  const start = boundaryPoint(sourceNode, ux, uy);
  const end = boundaryPoint(targetNode, -ux, -uy);
  const normalX = -uy;
  const normalY = ux;
  const midX = (start.x + end.x) / 2;
  const midY = (start.y + end.y) / 2;
  const control = {
    x: midX + normalX * bow * 2,
    y: midY + normalY * bow * 2,
  };
  const label = {
    x: (start.x + 2 * control.x + end.x) / 4,
    y: (start.y + 2 * control.y + end.y) / 4,
  };
  return {
    path: `M${rounded(start.x)} ${rounded(start.y)}`
      + `Q${rounded(control.x)} ${rounded(control.y)} ${rounded(end.x)} ${rounded(end.y)}`,
    label,
  };
}

function markerFor(id, color) {
  const marker = makeSvg('marker', {
    id,
    viewBox: '0 0 10 10',
    refX: 9,
    refY: 5,
    markerWidth: 8,
    markerHeight: 8,
    markerUnits: 'userSpaceOnUse',
    orient: 'auto-start-reverse',
  });
  marker.append(makeSvg('path', {d: 'M0 1L9 5L0 9Z', fill: color}));
  return marker;
}

class WorkflowRunGraph {
  constructor(host, options) {
    this.host = host;
    this.options = {...options};
    this.uid = `wrg-${++instanceSeq}`;
    this.abort = new AbortController();
    this.destroyed = false;
    this.selectedId = textOf(options.selectedNodeId);
    this.userAdjusted = false;
    this.hasRendered = false;
    this.scale = 1;
    this.offsetX = 0;
    this.offsetY = 0;
    this.layout = null;
    this.layoutSignature = '';
    this.messageSignature = '';
    this.nodes = [];
    this.nodesById = new Map();
    this.dependencies = [];
    this.dependencyPairs = new Set();
    this.messages = [];
    this.messageGroups = [];
    this.warnings = [];
    this.nodeElements = new Map();
    this.messageButtons = new Map();
    this.messageGroupsByIndex = new Map();
    this.dialogKey = '';
    this.dialogOpener = null;
    this.lastWidth = 0;
    this.lastHeight = 0;
    this.drag = null;
    this._build();
    this.scene.addEventListener('click', (event) => this._handleSceneClick(event), {
      signal: this.abort.signal,
    });
    this._bind();
    this._refresh();
    if (typeof ResizeObserver === 'function') {
      this.resizeObserver = new ResizeObserver(() => this._handleResize());
      this.resizeObserver.observe(this.canvas);
    }
  }

  _build() {
    this.root = makeElement('div', 'wrg');
    this.root.setAttribute('role', 'group');
    this.root.setAttribute('aria-label', textOf(this.options.ariaLabel) || '工作流运行图');

    this.canvas = makeElement('div', 'wrg-canvas');
    this.scene = makeElement('div', 'wrg-scene');
    this.canvas.append(this.scene);

    this.controls = makeElement('div', 'wrg-controls');
    this.controls.setAttribute('role', 'toolbar');
    this.controls.setAttribute('aria-label', '运行图缩放');
    this.zoomOutButton = makeElement('button', 'wrg-zoom-button', '−');
    this.zoomOutButton.type = 'button';
    this.zoomOutButton.setAttribute('aria-label', '缩小运行图');
    this.zoomValue = makeElement('span', 'wrg-zoom-value', '100%');
    this.zoomValue.setAttribute('aria-hidden', 'true');
    this.zoomInButton = makeElement('button', 'wrg-zoom-button', '+');
    this.zoomInButton.type = 'button';
    this.zoomInButton.setAttribute('aria-label', '放大运行图');
    this.fitButton = makeElement('button', 'wrg-fit-button', '适应');
    this.fitButton.type = 'button';
    this.fitButton.setAttribute('aria-label', '适应画布');
    this.controls.append(this.zoomOutButton, this.zoomValue, this.zoomInButton, this.fitButton);

    this.empty = makeElement('div', 'wrg-empty');
    this.empty.setAttribute('role', 'status');
    this.emptyText = makeElement('p', '', textOf(this.options.emptyMessage) || DEFAULT_EMPTY_MESSAGE);
    this.empty.append(this.emptyText);

    this.srSummary = makeElement('p', 'wrg-sr-only');
    this.canvas.append(this.controls, this.empty, this.srSummary);

    this.footer = makeElement('div', 'wrg-foot');
    this.footerSummary = makeElement('span', 'wrg-foot-summary');
    this.depLegend = makeElement('span', 'wrg-legend-item');
    this.depLegend.append(
      makeElement('i', 'wrg-legend-line is-dependency'),
      makeElement('span', 'wrg-legend-label', '执行依赖'),
      makeElement('span', 'wrg-legend-count'),
    );
    this.messageLegend = makeElement('span', 'wrg-legend-item');
    this.messageLegend.append(
      makeElement('i', 'wrg-legend-line is-message'),
      makeElement('span', 'wrg-legend-label', '实际消息'),
      makeElement('span', 'wrg-legend-count'),
    );
    this.footer.append(this.footerSummary, this.depLegend, this.messageLegend);

    this.dialog = this._buildDialog();
    this.root.append(this.canvas, this.footer, this.dialog);
    this.host.replaceChildren(this.root);
  }

  _buildDialog() {
    const dialog = makeElement('dialog', 'wrg-dialog');
    this.dialogTitleId = `${this.uid}-messages-title`;
    this.dialogRouteId = `${this.uid}-messages-route`;
    dialog.setAttribute('aria-labelledby', this.dialogTitleId);
    dialog.setAttribute('aria-describedby', this.dialogRouteId);

    const head = makeElement('div', 'wrg-dialog-head');
    const title = makeElement('h2', '', '步骤消息');
    title.id = this.dialogTitleId;
    this.dialogClose = makeElement('button', 'wrg-dialog-close', '关闭');
    this.dialogClose.type = 'button';
    head.append(title, this.dialogClose);

    const body = makeElement('div', 'wrg-dialog-body');
    this.dialogRoute = makeElement('p', 'wrg-dialog-route');
    this.dialogRoute.id = this.dialogRouteId;
    this.dialogList = makeElement('div', 'wrg-message-list');
    body.append(this.dialogRoute, this.dialogList);
    dialog.append(head, body);
    return dialog;
  }

  _bind() {
    const {signal} = this.abort;
    this.zoomOutButton.addEventListener('click', () => this.zoomOut(), {signal});
    this.zoomInButton.addEventListener('click', () => this.zoomIn(), {signal});
    this.fitButton.addEventListener('click', () => this.fit(), {signal});
    this.canvas.addEventListener('wheel', (event) => this._handleWheel(event), {
      passive: false,
      signal,
    });
    this.canvas.addEventListener('pointerdown', (event) => this._handlePointerDown(event), {signal});
    this.canvas.addEventListener('pointermove', (event) => this._handlePointerMove(event), {signal});
    this.canvas.addEventListener('pointerup', (event) => this._endDrag(event), {signal});
    this.canvas.addEventListener('pointercancel', (event) => this._endDrag(event), {signal});
    this.canvas.addEventListener('dblclick', (event) => {
      if (event.target.closest?.('button, [data-wrg-message-hit]')) return;
      this.fit();
    }, {signal});
    this.dialogClose.addEventListener('click', () => this.dialog.close(), {signal});
    this.dialog.addEventListener('click', (event) => {
      if (event.target === this.dialog) this.dialog.close();
    }, {signal});
    this.dialog.addEventListener('close', () => {
      this.dialogKey = '';
      const opener = this.dialogOpener;
      this.dialogOpener = null;
      if (opener?.isConnected) opener.focus({preventScroll: true});
    }, {signal});
  }

  update(next = {}) {
    if (this.destroyed || !next || typeof next !== 'object') return this;
    if ('nodes' in next) this.options.nodes = next.nodes;
    if ('dependencies' in next) this.options.dependencies = next.dependencies;
    if ('sequence' in next) this.options.sequence = next.sequence;
    if ('messages' in next) this.options.messages = next.messages;
    if ('direction' in next) this.options.direction = next.direction;
    if ('emptyMessage' in next) this.options.emptyMessage = next.emptyMessage;
    if ('ariaLabel' in next) this.options.ariaLabel = next.ariaLabel;
    if ('onSelectNode' in next) this.options.onSelectNode = next.onSelectNode;
    if ('onOpenMessages' in next) this.options.onOpenMessages = next.onOpenMessages;
    if ('renderMessageHtml' in next) this.options.renderMessageHtml = next.renderMessageHtml;
    if ('selectedNodeId' in next) this.selectedId = textOf(next.selectedNodeId);
    this._refresh();
    return this;
  }

  setSelectedNode(nodeId, {focus = false} = {}) {
    if (this.destroyed) return this;
    const id = textOf(nodeId);
    this.selectedId = id;
    this._syncSelection();
    if (focus && id) this.nodeElements.get(id)?.focus({preventScroll: true});
    return this;
  }

  refreshLayout() {
    if (this.destroyed) return this;
    this.layoutSignature = '';
    this._refresh({fit: true, force: true});
    return this;
  }

  fit() {
    if (this.destroyed || !this.layout) return this;
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (!width || !height) return this;
    const padding = 16;
    const rawScale = Math.min(
      (width - padding * 2) / this.layout.width,
      (height - padding * 2) / this.layout.height,
      1,
    );
    this.scale = Math.max(0.15, rawScale);
    this.offsetX = (width - this.layout.width * this.scale) / 2;
    this.offsetY = (height - this.layout.height * this.scale) / 2;
    this.userAdjusted = false;
    this._applyTransform();
    return this;
  }

  zoomIn() {
    return this._zoomAtCenter(1.2);
  }

  zoomOut() {
    return this._zoomAtCenter(1 / 1.2);
  }

  getLayout() {
    return {
      direction: this.layout?.direction || null,
      compact: Boolean(this.layout?.compact),
      width: this.layout?.width || 0,
      height: this.layout?.height || 0,
      nodes: this.layout
        ? Object.fromEntries([...this.layout.positions].map(([id, point]) => [id, {...point}]))
        : {},
      warnings: [...this.warnings],
    };
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.abort.abort();
    this.resizeObserver?.disconnect();
    if (this.dialog.open) this.dialog.close();
    this.root.remove();
    if (instances.get(this.host) === this) instances.delete(this.host);
  }

  _refresh({fit = false, force = false} = {}) {
    if (this.destroyed) return;
    const focus = this._captureFocus();
    this.root.setAttribute('aria-label', textOf(this.options.ariaLabel) || '工作流运行图');
    this.warnings = [];
    this.nodes = normalizeNodes(this.options.nodes, this.warnings);
    this.nodesById = new Map(this.nodes.map((node) => [node.id, node]));
    const nodeIds = new Set(this.nodesById.keys());

    const dependencyEdges = normalizeDependencies(
      this.options.dependencies,
      nodeIds,
      this.warnings,
    );
    const orderedEdges = normalizeDependencies(
      sequenceDependencies(this.options.sequence, nodeIds, this.warnings),
      nodeIds,
      this.warnings,
      '顺序依赖',
    );
    const seen = new Set();
    this.dependencies = [];
    for (const edge of [...dependencyEdges, ...orderedEdges]) {
      const key = dependencyKey(edge.from, edge.to);
      if (seen.has(key)) continue;
      seen.add(key);
      this.dependencies.push(edge);
    }
    this.dependencyPairs = new Set(this.dependencies.map((edge) => dependencyKey(edge.from, edge.to)));

    this.messages = normalizeMessages(this.options.messages, nodeIds, this.warnings);
    this.messageGroups = groupMessages(this.messages, this.nodesById);

    if (this.selectedId && !nodeIds.has(this.selectedId)) this.selectedId = '';

    if (!this.nodes.length) {
      this.layout = null;
      this.layoutSignature = '';
      this.messageSignature = '';
      this.scene.replaceChildren();
      this.nodeElements.clear();
      this.messageButtons.clear();
      this.messageGroupsByIndex.clear();
      if (this.dialog.open) this.dialog.close();
      this._syncFooter();
      this._applyTransform();
      this.hasRendered = true;
      return;
    }

    const width = this.canvas.clientWidth || this.lastWidth || 720;
    const direction = resolveDirection(this.options.direction, width);
    const metrics = nodeMetrics(width);
    const compact = width > 0 && width < AUTO_VERTICAL_WIDTH;
    const signature = this._layoutSignature(direction, metrics, compact);
    const previousDirection = this.layout?.direction;
    const layoutChanged = force || this.layoutSignature !== signature;

    if (layoutChanged) {
      this.layout = dagreLayout(this.nodes, this.dependencies, direction, metrics, compact);
      this.layoutSignature = signature;
      this._buildScene();
    } else {
      this._syncNodes();
    }

    if (layoutChanged || this._currentMessageSignature() !== this.messageSignature) {
      this._renderMessages();
      this.messageSignature = this._currentMessageSignature();
    }

    this._syncSelection();
    this._syncFooter();
    this._syncDialog();

    if (fit || !this.hasRendered || (layoutChanged && (!this.userAdjusted || previousDirection !== direction))) {
      if (layoutChanged && previousDirection && previousDirection !== direction) this.userAdjusted = false;
      this.fit();
    } else {
      this._clampTransform();
      this._applyTransform();
    }
    this.hasRendered = true;
    this._restoreFocus(focus);
  }

  _layoutSignature(direction, metrics, compact) {
    const nodes = this.nodes.map((node) => node.id).join('\u001f');
    const edges = this.dependencies.map((edge) => `${edge.from}>${edge.to}`).join('\u001f');
    return `${direction}\u001e${compact ? 'compact' : 'wide'}\u001e${metrics.width}x${metrics.height}\u001e${nodes}\u001e${edges}`;
  }

  _currentMessageSignature() {
    return JSON.stringify(this.messageGroups.map((group) => ({
      from: group.from,
      to: group.to,
      fromTitle: group.fromTitle,
      toTitle: group.toTitle,
      messages: group.messages.map((message) => ({
        id: message.id,
        text: message.text,
        replyTo: message.replyTo,
        createdAt: message.createdAt,
      })),
    })));
  }

  _buildScene() {
    this.nodeElements.clear();
    this.messageButtons.clear();
    this.messageGroupsByIndex.clear();
    this.scene.replaceChildren();
    this.scene.style.width = `${rounded(this.layout.width)}px`;
    this.scene.style.height = `${rounded(this.layout.height)}px`;

    this.svg = makeSvg('svg', {
      class: 'wrg-edges',
      'aria-hidden': 'true',
      focusable: 'false',
      width: rounded(this.layout.width),
      height: rounded(this.layout.height),
      viewBox: `0 0 ${rounded(this.layout.width)} ${rounded(this.layout.height)}`,
    });
    const defs = makeSvg('defs');
    defs.append(
      markerFor(`${this.uid}-dep-arrow`, '#b6c7bc'),
      markerFor(`${this.uid}-msg-arrow`, '#4c7fb2'),
    );
    this.depLayer = makeSvg('g', {class: 'wrg-dependency-layer'});
    this.msgLayer = makeSvg('g', {class: 'wrg-message-layer'});
    this.svg.append(defs, this.depLayer, this.msgLayer);
    this.scene.append(this.svg);

    for (const node of this.nodes) {
      const button = this._createNodeButton(node);
      this.nodeElements.set(node.id, button);
      this.scene.append(button);
      this._syncNode(button, node);
    }
    this._renderDependencyEdges();
  }

  _createNodeButton(node) {
    const point = this.layout.positions.get(node.id);
    const button = makeElement('button', 'wrg-node');
    button.type = 'button';
    button.dataset.wrgNode = node.id;
    button.style.left = `${rounded(point.x - point.width / 2)}px`;
    button.style.top = `${rounded(point.y - point.height / 2)}px`;
    button.style.width = `${point.width}px`;
    button.style.height = `${point.height}px`;
    button.style.setProperty('--wrg-node-width', `${point.width}px`);

    const head = makeElement('span', 'wrg-node-head');
    const title = makeElement('span', 'wrg-node-title');
    title.dir = 'auto';
    const status = makeElement('span', 'wrg-node-status');
    const dot = makeElement('i', 'wrg-status-dot');
    dot.setAttribute('aria-hidden', 'true');
    const statusLabel = makeElement('span', 'wrg-status-label');
    status.append(dot, statusLabel);
    head.append(title, status);

    const model = makeElement('span', 'wrg-node-model');
    model.dir = 'auto';
    const activity = makeElement('span', 'wrg-node-activity');
    activity.dir = 'auto';
    button.append(head, model, activity);
    return button;
  }

  _syncNode(button, node) {
    const presentation = statusPresentation(node.status);
    const selected = node.id === this.selectedId;
    button.dataset.status = presentation.tone;
    button.dataset.wrgStatus = presentation.key;
    button.classList.toggle('is-selected', selected);
    button.setAttribute('aria-pressed', String(selected));
    button.querySelector('.wrg-node-title').textContent = node.title;
    button.querySelector('.wrg-status-label').textContent = presentation.label;
    button.querySelector('.wrg-node-model').textContent = node.model;
    const activity = button.querySelector('.wrg-node-activity');
    activity.textContent = node.activity;
    activity.hidden = !node.activity;
    const labelParts = [
      node.title,
      node.model,
      `状态：${presentation.label}`,
    ];
    if (node.activity) labelParts.push(`活动：${node.activity}`);
    button.setAttribute('aria-label', labelParts.join('，'));
  }

  _syncNodes() {
    for (const node of this.nodes) {
      const button = this.nodeElements.get(node.id);
      if (!button) continue;
      this._syncNode(button, node);
    }
    for (const [id, button] of this.nodeElements) {
      if (!this.nodesById.has(id)) {
        button.remove();
        this.nodeElements.delete(id);
      }
    }
    // Reordering the DOM on every status poll would drop focus. Only move
    // nodes when the caller actually changed their order.
    const currentOrder = [...this.scene.querySelectorAll('[data-wrg-node]')]
      .map((button) => button.dataset.wrgNode);
    const nextOrder = this.nodes.map((node) => node.id);
    if (currentOrder.some((id, index) => id !== nextOrder[index])) {
      for (const node of this.nodes) this.scene.append(this.nodeElements.get(node.id));
    }
  }

  _renderDependencyEdges() {
    const layer = this.depLayer;
    if (!layer) return;
    layer.replaceChildren();
    for (const edge of this.dependencies) {
      const sourceNode = this.layout.positions.get(edge.from);
      const targetNode = this.layout.positions.get(edge.to);
      if (!sourceNode || !targetNode) continue;
      const points = dependencyPoints(sourceNode, targetNode, this.layout.direction, this.layout.metrics);
      const path = makeSvg('path', {
        class: 'wrg-dependency-edge',
        d: orthogonalPath(points.source, points.target, points.horizontal),
        'marker-end': `url(#${this.uid}-dep-arrow)`,
      });
      path.dataset.wrgDependency = `${edge.from}>${edge.to}`;
      layer.append(path);
    }
  }

  _renderMessages() {
    if (!this.msgLayer) return;
    this.msgLayer.replaceChildren();
    for (const button of this.messageButtons.values()) button.remove();
    this.messageButtons.clear();
    this.messageGroupsByIndex.clear();

    const pairGroups = new Map();
    for (const group of this.messageGroups) {
      const pair = [group.from, group.to].sort().join('\u0001');
      if (!pairGroups.has(pair)) pairGroups.set(pair, []);
      pairGroups.get(pair).push(group);
    }

    this.messageGroups.forEach((group, index) => {
      const sourceNode = this.layout.positions.get(group.from);
      const targetNode = this.layout.positions.get(group.to);
      if (!sourceNode || !targetNode) return;
      const pair = [group.from, group.to].sort().join('\u0001');
      const siblings = pairGroups.get(pair) || [group];
      const siblingIndex = siblings.indexOf(group);
      const hasSiblings = siblings.length > 1;
      const canonicalPair = [group.from, group.to].sort();
      const routeSign = group.from === canonicalPair[0] ? 1 : -1;
      const signedDx = targetNode.x - sourceNode.x;
      const signedDy = targetNode.y - sourceNode.y;
      const dx = Math.abs(signedDx);
      const dy = Math.abs(signedDy);
      const horizontalGap = dx - targetNode.width;
      const shortHorizontalHop = dx > dy && horizontalGap < 48;
      const siblingSpacing = shortHorizontalHop ? 58 : 88;
      let bow = hasSiblings
        ? (siblingIndex - (siblings.length - 1) / 2) * siblingSpacing * routeSign
        : 0;
      if (!hasSiblings && this.dependencyPairs.has(dependencyKey(group.from, group.to))) {
        bow = 18;
      }
      const curve = messageCurve(sourceNode, targetNode, bow);
      if (!curve) return;

      const path = makeSvg('path', {
        class: 'wrg-message-edge',
        d: curve.path,
        'marker-end': `url(#${this.uid}-msg-arrow)`,
      });
      const hit = makeSvg('path', {
        class: 'wrg-message-hit',
        d: curve.path,
        'data-wrg-message-hit': index,
      });
      this.msgLayer.append(path, hit);

      // A two-way conversation gets one short pill per direction, so the two
      // real records stay separately clickable without stacking full excerpts
      // on top of one another. On a short horizontal hop the excerpt would run
      // across both cards, so use a count pill there too. The dialog always
      // shows the full record.
      const compactPill = hasSiblings || (dx > dy && horizontalGap < 120);
      const glyph = directionGlyph(signedDx, signedDy);
      const pillLabel = shortHorizontalHop
        ? String(group.messages.length)
        : compactPill
          ? (hasSiblings ? `${glyph} ${group.messages.length} 条` : `${group.messages.length} 条`)
          : group.label;
      const pillAccessibleLabel = compactPill
        ? `消息：${group.fromTitle} 到 ${group.toTitle}，${group.messages.length} 条，查看详情`
        : group.accessibleLabel;
      const labelPoint = {...curve.label};
      // A count pill on a short horizontal hop would cover the only visible
      // stretch of the blue dashed line. Lift it into the empty card gap so the
      // line still reads as the connector. Very short gaps get a count dot.
      if (!hasSiblings && compactPill && dx > dy && !shortHorizontalHop) labelPoint.y -= 20;
      const button = makeElement('button', shortHorizontalHop ? 'wrg-message-pill is-dot' : 'wrg-message-pill', pillLabel);
      button.type = 'button';
      button.dataset.wrgMessage = String(index);
      button.style.left = `${rounded(labelPoint.x)}px`;
      button.style.top = `${rounded(labelPoint.y)}px`;
      button.setAttribute('aria-haspopup', 'dialog');
      button.setAttribute('aria-label', pillAccessibleLabel);
      button.addEventListener('pointerenter', () => this._highlightMessage(index, true));
      button.addEventListener('pointerleave', () => this._highlightMessage(index, false));
      button.addEventListener('focus', () => this._highlightMessage(index, true));
      button.addEventListener('blur', () => this._highlightMessage(index, false));
      this.scene.append(button);
      this.messageButtons.set(index, button);
      this.messageGroupsByIndex.set(index, group);
    });
  }

  _highlightMessage(index, active) {
    const group = this.messageGroupsByIndex.get(index);
    if (!group) return;
    for (const path of this.msgLayer.querySelectorAll(`[data-wrg-message-hit="${index}"]`)) {
      path.classList.toggle('is-active', active);
      const visible = path.previousElementSibling;
      if (visible) visible.classList.toggle('is-active', active);
    }
  }

  _syncSelection() {
    for (const [id, button] of this.nodeElements) {
      const selected = id === this.selectedId;
      button.classList.toggle('is-selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
  }

  _syncFooter() {
    const empty = this.nodes.length === 0;
    this.root.classList.toggle('is-empty', empty);
    this.empty.hidden = !empty;
    this.controls.hidden = empty;
    this.footer.hidden = empty;
    if (empty) {
      this.emptyText.textContent = textOf(this.options.emptyMessage) || DEFAULT_EMPTY_MESSAGE;
      this.srSummary.textContent = this.emptyText.textContent;
      return;
    }
    const nodeCount = this.nodes.length;
    const completed = this.nodes.filter((node) => statusPresentation(node.status).tone === 'completed').length;
    this.footerSummary.textContent = `${formatCount(nodeCount, '个步骤')}${completed ? ` · ${completed} 已完成` : ''}`;
    this.depLegend.hidden = this.dependencies.length === 0;
    this.depLegend.querySelector('.wrg-legend-count').textContent = this.dependencies.length
      ? String(this.dependencies.length)
      : '';
    this.messageLegend.hidden = this.messages.length === 0;
    this.messageLegend.querySelector('.wrg-legend-count').textContent = this.messages.length
      ? String(this.messages.length)
      : '';
    this.srSummary.textContent = `${nodeCount} 个步骤；${this.dependencies.length} 条依赖关系；${this.messages.length} 条消息记录。`;
  }

  _syncDialog() {
    if (!this.dialog.open || !this.dialogKey) return;
    const group = this.messageGroups.find((item) => item.key === this.dialogKey);
    if (!group) {
      this.dialog.close();
      return;
    }
    this._renderDialogContent(group);
  }

  _renderDialogContent(group) {
    this.dialogRoute.textContent = `${group.fromTitle} → ${group.toTitle} · ${group.messages.length} 条消息`;
    this.dialogList.replaceChildren();
    for (const message of group.messages) {
      const article = makeElement('article', 'wrg-message-record');
      const head = makeElement('header', 'wrg-message-record-head');
      const route = makeElement('strong', '', `${group.fromTitle} → ${group.toTitle}`);
      const time = formatTime(message.createdAt);
      head.append(route);
      if (time) head.append(makeElement('time', '', time));
      article.append(head);
      if (message.text) {
        const renderHtml = this.options.renderMessageHtml;
        let rendered = null;
        if (typeof renderHtml === 'function') {
          try { rendered = renderHtml(message.text); } catch { rendered = null; }
        }
        if (typeof rendered === 'string' && rendered) {
          const body = makeElement('div', 'wrg-message-text wrg-md');
          body.innerHTML = rendered;
          article.append(body);
        } else if (!rendered) {
          article.append(makeElement('p', 'wrg-message-text', message.text));
        }
      }
      // Message/reply IDs are debug identifiers, not conversation content:
      // keep them in a collapsed secondary region instead of the message flow.
      if (message.id || message.replyTo) {
        const metaDetails = makeElement('details', 'wrg-message-meta-details');
        metaDetails.append(makeElement('summary', '', '消息信息'));
        const meta = makeElement('p', 'wrg-message-meta');
        if (message.id) meta.append(makeElement('span', '', `消息 ID：${message.id}`));
        if (message.replyTo) meta.append(makeElement('span', '', `回复 ID：${message.replyTo}`));
        metaDetails.append(meta);
        article.append(metaDetails);
      }
      if (message.id) article.dataset.wrgMessageId = message.id;
      this.dialogList.append(article);
    }
  }

  _openMessages(index, opener, source) {
    const group = this.messageGroupsByIndex.get(index);
    if (!group) return;
    this.dialogKey = group.key;
    this.dialogOpener = opener || null;
    this._renderDialogContent(group);
    try {
      this.options.onOpenMessages?.(
        {from: group.from, to: group.to, messages: group.messages.map((message) => message.raw)},
        {source, graph: this},
      );
    } catch (error) {
      console.error('onOpenMessages failed', error);
    }
    this.root.dispatchEvent(new CustomEvent('workflow-message-open', {
      bubbles: true,
      composed: true,
      detail: {
        from: group.from,
        to: group.to,
        messages: group.messages.map((message) => message.raw),
      },
    }));
    if (typeof this.dialog.showModal === 'function') {
      if (!this.dialog.open) this.dialog.showModal();
    } else {
      this.dialog.setAttribute('open', '');
    }
  }

  _handleSceneClick(event) {
    const nodeButton = event.target.closest?.('[data-wrg-node]');
    if (nodeButton) {
      const node = this.nodesById.get(nodeButton.dataset.wrgNode);
      if (!node) return;
      this.selectedId = node.id;
      this._syncSelection();
      const source = event.detail === 0 ? 'keyboard' : 'pointer';
      try {
        this.options.onSelectNode?.(node.raw, {id: node.id, source, graph: this});
      } catch (error) {
        console.error('onSelectNode failed', error);
      }
      this.root.dispatchEvent(new CustomEvent('workflow-node-select', {
        bubbles: true,
        composed: true,
        detail: {node: node.raw, id: node.id, source},
      }));
      return;
    }
    const messageButton = event.target.closest?.('[data-wrg-message]');
    if (messageButton) {
      const index = Number(messageButton.dataset.wrgMessage);
      this._openMessages(index, messageButton, event.detail === 0 ? 'keyboard' : 'pointer');
      return;
    }
    const hit = event.target.closest?.('[data-wrg-message-hit]');
    if (hit) {
      const index = Number(hit.dataset.wrgMessageHit);
      const opener = this.messageButtons.get(index) || null;
      this._openMessages(index, opener, 'pointer');
    }
  }

  _handleWheel(event) {
    if (!(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    const rect = this.canvas.getBoundingClientRect();
    this._zoomAt(
      event.clientX - rect.left,
      event.clientY - rect.top,
      this.scale * Math.exp(-event.deltaY * 0.0015),
    );
  }

  _handlePointerDown(event) {
    if (this.destroyed || !this.layout) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (event.target.closest?.('button, a, input, textarea, select, [data-wrg-message-hit]')) return;
    this.drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: this.offsetX,
      offsetY: this.offsetY,
      moved: false,
    };
    this.canvas.setPointerCapture?.(event.pointerId);
    this.canvas.classList.add('is-panning');
    event.preventDefault();
  }

  _handlePointerMove(event) {
    if (!this.drag || this.drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - this.drag.startX;
    const dy = event.clientY - this.drag.startY;
    if (Math.abs(dx) + Math.abs(dy) > 2) this.drag.moved = true;
    this.offsetX = this.drag.offsetX + dx;
    this.offsetY = this.drag.offsetY + dy;
    if (this.drag.moved) {
      this.userAdjusted = true;
      this._clampTransform();
      this._applyTransform();
    }
  }

  _endDrag(event) {
    if (!this.drag || this.drag.pointerId !== event.pointerId) return;
    this.canvas.releasePointerCapture?.(event.pointerId);
    this.canvas.classList.remove('is-panning');
    this.drag = null;
  }

  _zoomAtCenter(factor) {
    if (!this.layout) return this;
    return this._zoomAt(this.canvas.clientWidth / 2, this.canvas.clientHeight / 2, this.scale * factor);
  }

  _zoomAt(px, py, requestedScale) {
    if (!this.layout) return this;
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, requestedScale));
    if (Math.abs(next - this.scale) < 0.001) return this;
    const sceneX = (px - this.offsetX) / this.scale;
    const sceneY = (py - this.offsetY) / this.scale;
    this.scale = next;
    this.offsetX = px - sceneX * next;
    this.offsetY = py - sceneY * next;
    this.userAdjusted = true;
    this._clampTransform();
    this._applyTransform();
    return this;
  }

  _clampTransform() {
    if (!this.layout) return;
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (!width || !height) return;
    const contentWidth = this.layout.width * this.scale;
    const contentHeight = this.layout.height * this.scale;
    const minVisible = Math.min(80, width / 3);
    if (contentWidth <= width) {
      this.offsetX = Math.min(width - contentWidth, Math.max(0, this.offsetX));
    } else {
      this.offsetX = Math.min(width - minVisible, Math.max(minVisible - contentWidth, this.offsetX));
    }
    if (contentHeight <= height) {
      this.offsetY = Math.min(height - contentHeight, Math.max(0, this.offsetY));
    } else {
      this.offsetY = Math.min(height - minVisible, Math.max(minVisible - contentHeight, this.offsetY));
    }
  }

  _applyTransform() {
    this.scene.style.transform = `translate(${rounded(this.offsetX)}px, ${rounded(this.offsetY)}px) scale(${rounded(this.scale)})`;
    this.zoomValue.textContent = `${Math.round(this.scale * 100)}%`;
  }

  _handleResize() {
    if (this.destroyed) return;
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (!width || !height) return;
    const widthChanged = width !== this.lastWidth;
    const heightChanged = height !== this.lastHeight;
    this.lastWidth = width;
    this.lastHeight = height;
    if (!widthChanged && !heightChanged) return;
    if (!this.nodes.length) return;
    const direction = resolveDirection(this.options.direction, width);
    const metrics = nodeMetrics(width);
    const compact = width > 0 && width < AUTO_VERTICAL_WIDTH;
    const layoutSizeChanged = this.layout
      && (metrics.width !== this.layout.metrics.width
        || metrics.height !== this.layout.metrics.height
        || direction !== this.layout.direction
        || compact !== this.layout.compact);
    if (layoutSizeChanged) {
      this._refresh({fit: true, force: true});
    } else if (!this.userAdjusted) {
      this.fit();
    } else {
      this._clampTransform();
      this._applyTransform();
    }
  }

  _captureFocus() {
    const active = document.activeElement;
    if (!active?.dataset) return null;
    if (active.dataset.wrgNode) return {type: 'node', id: active.dataset.wrgNode};
    if (active.dataset.wrgMessage) return {type: 'message', index: Number(active.dataset.wrgMessage)};
    return null;
  }

  _restoreFocus(focus) {
    if (!focus) return;
    if (focus.type === 'node') {
      this.nodeElements.get(focus.id)?.focus({preventScroll: true});
    } else if (focus.type === 'message') {
      this.messageButtons.get(focus.index)?.focus({preventScroll: true});
    }
  }
}

export function mountWorkflowRunGraph(target, options = {}) {
  const host = typeof target === 'string' ? document.querySelector(target) : target;
  if (!host || typeof host.replaceChildren !== 'function') {
    throw new TypeError('mountWorkflowRunGraph: target must be a DOM element or a selector that resolves to one');
  }
  const previous = instances.get(host);
  if (previous) previous.destroy();
  const graph = new WorkflowRunGraph(host, options);
  instances.set(host, graph);
  return graph;
}
