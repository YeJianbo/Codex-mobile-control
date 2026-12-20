// 「最近 14 天 · 活跃分钟」的深浅档位两个毛病：
//
// 1. 按 `d`（全部历史）的最大值归一，但卡片只渲染最近 14 天（`D`）。
//    只要过去某天特别高，最近两周的值就全挤进低档：364、338、483
//    分到同一个 heat-1，和数字大小对不上。
// 2. 即使改成按可见区间归一，线性分档也分不开长尾：17 和 145
//    同为 heat-1，195 和 338 同为 heat-2。
//
// 14 张卡片要回答的是「哪几天更活跃」，是相对排序，不是绝对量。
// 改成按可见区间的**排名**分四档：非零值排序后按位置均匀落档，
// 最小的进 heat-1、最大的进 heat-4；具体分钟数在 title 和卡面数字里。
//
// 幂等：已应用时跳过。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

const OLD = 'let D=d.slice(-14),O=Math.max(1,...D.map(K=>K.activeMinutes));';
const NEW = 'let D=d.slice(-14),O=[...D].map(K=>K.activeMinutes).filter(K=>K>0).sort((K,a9)=>K-a9),heatOf=K=>{if(!K.activeMinutes)return 0;const q=O.length>1?O.indexOf(K.activeMinutes)/(O.length-1):0;return Math.min(4,1+Math.floor(q*3.999))};';

if (text.includes(OLD)) {
  text = text.replace(OLD, NEW);
} else if (text.includes('heatOf=K=>{if(!K.activeMinutes)return 0;')) {
  console.log(JSON.stringify({file: 'dist/app.js', already: true}));
  process.exit(0);
} else {
  throw Error('14 天活跃卡片归一锚点未命中');
}

// 档位计算改走 heatOf，模板里原来的单一表达式替换掉。
const CELL_OLD = 'heat-${K.activeMinutes?Math.max(1,Math.ceil(K.activeMinutes/O*4)):0}';
const CELL_NEW = 'heat-${heatOf(K)}';
if (!text.includes(CELL_OLD)) throw Error('14 天活跃卡片档位表达式未命中');
text = text.replace(CELL_OLD, CELL_NEW);

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
