// 总览「模型用量」排名与统计页「模型明细」必须同口径。
//
// 统计页用 p3() 按来源换算：agy/claude 的 totals.input 只含非缓存输入，
// 缓存读取在 cached 里，p3 会把它加回输入；Codex/ZCode 的 input 本身已含缓存。
// 排名卡片却直接拿 group.input + group.output，对 agy 漏掉了 94% 的缓存读取，
// 于是同一天的 gemini 在总览只有 786 万、在明细却是 1.31 亿。
// 复用 p3 就与明细表逐字段一致，且以后新增来源不会再次跑偏。
import fs from 'node:fs';

const file = new URL('../dist/app.js', import.meta.url);
let text = fs.readFileSync(file, 'utf8');

const before = 'const total=Number(group.total??((group.input||0)+(group.output||0)))||0;';
const after = 'const total=Number(group.total??p3({totals:group},row.id).total)||0;';

if (text.includes(after)) {
  console.log(JSON.stringify({ file: 'dist/app.js', patch: 'workbench-model-total', skipped: '已应用' }));
} else {
  if (!text.includes(before)) throw Error('模型用量排名补丁锚点缺失：' + before.slice(0, 80));
  text = text.replaceAll(before, after);
  fs.writeFileSync(file, text);
  console.log(JSON.stringify({ file: 'dist/app.js', patch: 'workbench-model-total', applied: true }));
}
