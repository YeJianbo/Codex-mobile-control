// 390px layout contract for the workflow page. jsdom has no layout engine, so
// this reads the CSS for the properties that make narrow screens work and
// asserts the page never claims a fixed desktop width.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const css = fs.readFileSync(fileURLToPath(new URL('../ui/workflow-studio.css', import.meta.url)), 'utf8');
const js = fs.readFileSync(fileURLToPath(new URL('../ui/workflow-studio.js', import.meta.url)), 'utf8');

test('narrow screens keep the workflow page inside 390px', () => {
  assert.match(css, /@media\(max-width:720px\)/);
  assert.match(css, /@media\(max-width:480px\)/);
  // 双栏在窄屏收成单栏。
  assert.match(css, /@media\(max-width:720px\)\{[^@]*\.wf-runs-grid\{grid-template-columns:1fr\}/);
  // 面板不设固定像素宽度；媒体查询里的断点不算布局宽度。
  assert.doesNotMatch(css, /(?:^|[;{]\s*)(?:min-)?width:\s*\d{3,}px/);
  // 阶段节点允许换行，85 个节点才不会挤成一条横向长条。
  assert.match(css, /\.wf-phase-nodes>li\{[^}]*overflow-wrap:anywhere/);
});

test('the run detail mounts the real run graph with engine order only', () => {
  // 运行详情交给 workflow-run-graph 渲染；节点、依赖和消息都来自后端记录。
  assert.match(js, /import \{mountWorkflowRunGraph\} from '\.\/workflow-run-graph\.js'/);
  // 旧顺序定义显式给 sequence，不靠节点数组顺序隐式成边。
  assert.match(js, /options\.sequence = nodes\.map\(\(node\) => node\.nodeId \|\| node\.id\)\.filter\(Boolean\)/);
  // 依赖字段真的存在才传，没有就不传。
  assert.match(js, /if \(Array\.isArray\(run\.dependencies\)\) options\.dependencies = run\.dependencies;/);
  // 轮询更新同一个图实例，换运行或离开页面才销毁。
  assert.match(js, /runGraph\.update\(\{/);
  assert.match(js, /runGraph\.destroy\(\)/);
});

test('step order is dragged on the graph, not from the single editor card', () => {
  // 图节点才是拖柄：只有编排图带 data-wf-graph-item 和 draggable。
  assert.match(js, /data-wf-graph-item=/);
  assert.match(js, /reorder \? ' draggable="true"' : ''/);
  // 编辑卡一次只显示一步，卡内不再渲染拖柄。
  assert.doesNotMatch(js, /class="wf-drag"/);
  assert.doesNotMatch(css, /\.wf-drag/);
  assert.match(css, /\.wf-graph>li\[data-wf-graph-item\]\{cursor:grab\}/);
  // 上移/下移在首末位明确禁用。
  assert.match(js, /data-wf-step-up[^>]*\(first \? 'disabled' : ''\)/);
  assert.match(js, /data-wf-step-down[^>]*\(last \? 'disabled' : ''\)/);
});

test('ZCode phases render from backend phases and nodes', () => {
  assert.match(js, /const groups = new Map\(\(run\.phases \|\| \[\]\)\.map/);
  assert.match(js, /node\.phase \|\| ''/);
  // 没有阶段数据时仍按引擎返回的顺序列出节点，不补造阶段。
  assert.match(js, /'步骤记录'/);
});
