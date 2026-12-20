// 统计页「Skills」视图里，表格已经列了每个技能的读取次数、会话数和最近读取时间；
// 表格下方又有一段「最近读取记录」，把同一次读取逐条再列一遍。
//
// 两处信息重叠：表格回答「哪个技能用得多」，事件流回答「刚才读了什么」。
// 后者在表格有数据时只是重复，且目前每条都来自同一个会话，读不出额外模式。
// 只保留表格，事件流整段移除。
//
// 幂等：已移除时跳过。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

const OLD = '<h4>最近读取记录</h4><div class="skill-history">${(D.recent||[]).map(G=>`<div class="event"><time>${new Date(G.time).toLocaleString("zh-CN")}</time><b>${F(G.name)}</b><span title="${F(G.session)}">会话 ${F(G.session.slice(0,8))}</span></div>`).join("")||\'<div class="empty">当前范围暂无可识别的技能读取请求。</div>\'}</div>';

if (text.includes(OLD)) {
  text = text.replace(OLD, '');
} else if (!text.includes('<h4>最近读取记录</h4>')) {
  console.log(JSON.stringify({file: 'dist/app.js', already: true}));
  process.exit(0);
} else {
  throw Error('技能页「最近读取记录」锚点未命中');
}

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
