// 统计页副标题由 harness 视图拼出来：skills 视图写「SKILL.md 读取次数。」，
// 但 Skills 表格里每行都有「读取次数」列、卡片上还有「技能读取请求」，
// 这句话既重复又不提供新信息；它还被渲染到表格下方，看起来像脚注而不是
// 页面说明。skills 视图不再追加这句，其余视图保持原样。
//
// 幂等：已应用时跳过。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

const OLD = 'a==="skills"?"SKILL.md 读取次数。":';
const NEW = 'a==="skills"?"":';

if (text.includes(OLD)) {
  text = text.replace(OLD, NEW);
} else if (text.includes('a==="skills"?"":')) {
  console.log(JSON.stringify({file: 'dist/app.js', already: true}));
  process.exit(0);
} else {
  throw Error('Skills 视图副标题锚点未命中');
}

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
