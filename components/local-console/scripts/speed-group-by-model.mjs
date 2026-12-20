// 统计页「Token 速度」的列表改按「模型 + 供应商」一行显示。
//
// 后端 tokenSpeedStats 的分组键是
// [model, provider, tier, effort, phase]，同一个人模型会因为档位、
// 思考强度、回复类型不同拆成多行，界面上就是「gpt-6.2-sol」出现两次。
//
// 后端已经额外返回 modelGroups（src/speed-groups.mjs 里聚合好，
// 平均速度按总量加权），这里把列表数据源换成它：
//   - 标题只留模型名，供应商单独一个 chip
//   - 档位 / 强度 / 回复类型收成一行小标签
//   - 会话明细仍然用原来的 groups（展开后逐会话列出）
//
// 幂等：已应用时跳过。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

const OLD =
  '(e.groups||[]).map(C=>`<details class="speed-model" data-speed-model="${F(JSON.stringify(C.model??null))}" data-speed-tier="${F(JSON.stringify(C.tier??null))}" data-speed-key="${F(e0(C))}"><summary><b>${F(C.model||"未记录模型")} ${h3(C.tier)} · ${F(_3(C))}</b>';

const NEW =
  '((e.modelGroups&&e.modelGroups.length?e.modelGroups:e.groups)||[]).map(C=>`<details class="speed-model" data-speed-model="${F(JSON.stringify(C.model??null))}" data-speed-provider="${F(JSON.stringify(C.provider??null))}" data-speed-key="${F(e0(C))}"><summary><b>${F(C.model||"未记录模型")}${C.provider?` <span class="speed-provider">${F(/^(local|aimami_relay)_/.test(String(C.provider))?"第三方中转":String(C.provider))}</span>`:""}</b>${C.variants?`<span class="speed-tags">${[...new Set(C.variants.map(V=>[{low:"低",medium:"中",high:"高",xhigh:"更高",max:"Max",ultra:"Ultra"}[V.effort]||"",V.phase==="commentary"?"进度说明":V.phase==="final_answer"?"最终回复":""].filter(Boolean).join("·")||"默认"))].map(V=>`<span class="speed-tier">${F(V)}</span>`).join("")}</span>`:`${h3(C.tier)} · ${F(_3(C))}`}';

if (text.includes(OLD)) {
  text = text.replace(OLD, NEW);
} else if (!text.includes('e.modelGroups&&e.modelGroups.length')) {
  throw Error('速度列表渲染锚点未命中');
}

// 会话明细挂载：modelGroups 里的行自带 sessions，也要进查找表，
// 否则聚合后的 <details> 展开是空的。
// 键里补上 provider——同一模型在不同供应商下是两行，不加会互相覆盖。
const OLD_E0 = 'e0=e=>JSON.stringify([e.model??null,e.tier??null,e.effort??null,e.phase??null])';
const NEW_E0 = 'e0=e=>JSON.stringify([e.model??null,e.provider??null,e.tier??null,e.effort??null,e.phase??null])';
if (text.includes(OLD_E0)) {
  text = text.replace(OLD_E0, NEW_E0);
} else if (!text.includes('e.provider??null,e.tier')) {
  throw Error('e0 锚点未命中');
}

const OLD_BIND = 'let a=new Map((t.groups||[]).map(n=>[e0(n),n]));';
const NEW_BIND = 'let a=new Map([...(t.groups||[]),...(t.modelGroups||[])].map(n=>[e0(n),n]));';
if (text.includes(OLD_BIND)) {
  text = text.replace(OLD_BIND, NEW_BIND);
} else if (!text.includes('...(t.modelGroups||[])')) {
  throw Error('会话挂载锚点未命中');
}

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
