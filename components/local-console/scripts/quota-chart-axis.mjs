// 统计页「配额」视图的两张折线图（Credits 余额、配额剩余趋势）共用一套坐标系：
// Y 轴标签右对齐在 x=47，绘图区从 x=60 开始。
//
// Credits 余额是五位整数带千分位（19,122.8），标签宽度超过 47px，左侧被
// viewBox 裁掉一位，显示成「9,122.8」。把标签右对齐点移到 76、绘图区起点
// 移到 88，给七位数字留出空间；绘图区宽度从 1040 收到 1012，右端仍是 1100。
//
// 这个文件由 vendor 提供，改在 dist/ 会被上游覆盖，所以做成补丁。
// 幂等：已应用时跳过。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/console-panels.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

const edits = [
  ['x="47" y=', 'x="76" y='],
  ['=== 1 ? 580 : 60 +', '=== 1 ? 580 : 88 +'],
  ['* 1040)', '* 1012)'],
];

let applied = 0;
for (const [from, to] of edits) {
  if (text.includes(from)) {
    text = text.split(from).join(to);
    applied += 1;
  }
}

if (applied === 0) {
  if (text.includes('x="76" y=')) {
    console.log(JSON.stringify({file: 'dist/console-panels.js', already: true}));
    process.exit(0);
  }
  throw Error('配额图坐标锚点未命中');
}

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/console-panels.js', applied, changed: text !== before}));
