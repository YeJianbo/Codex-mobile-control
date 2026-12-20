// 总览「每小时用量」柱状图只有 0 / 半值 / 最大值三条网格线，
// 最大值由数据决定，于是出现 0 / 1.15 亿 / 2.30 亿 这种刻度。
// 和统计页柱状图一样，步长取 1/2/2.5/5 × 10^n，顶部抬到步长的整数倍，
// 让刻度落在 0 / 10 亿 / 20 亿 这类能直接读的数上。
//
// `format` 由调用方传入（亿/万压缩），这里只决定"取哪几个刻度值"。
//
// 幂等：已应用时跳过。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

const OLD = 'const max=Math.max(...values),left=80,right=706,top=18,bottom=178,span=right-left;';
const NEW = `const peak=Math.max(...values),left=80,right=706,top=18,bottom=178,span=right-left;
 // 步长 1/2/2.5/5 × 10^n，选刻度条数最接近 3 的那一档。
 const cands=[];
 for(const p of [1,10,100,1e3,1e4,1e5,1e6,1e7,1e8,1e9])for(const k of [1,2,2.5,5]){
  const st=k*p,tk=Math.ceil(peak/st);
  if(Number.isInteger(st)&&tk>=2&&tk<=5)cands.push({st,tk});
 }
 cands.sort((a,b)=>Math.abs(a.tk-3)-Math.abs(b.tk-3)||a.st-b.st);
 const {st:step,tk:ticks}=cands[0]||{st:Math.max(1,peak),tk:1};
 const max=step*ticks;`;

if (text.includes(OLD)) {
  text = text.replace(OLD, NEW);
} else if (text.includes('const {st:step,tk:ticks}=cands[0]||{st:Math.max(1,peak),tk:1};')) {
  console.log(JSON.stringify({file: 'dist/app.js', already: true}));
  process.exit(0);
} else {
  throw Error('总览柱状图刻度锚点未命中');
}

// 网格线与标签由 0/.5/1 三条改成按步长等分的 ticks+1 条。
const GRID_OLD = "${[0,.5,1].map(r=>`<line x1=\"${left}\" x2=\"${right}\" y1=\"${y(r*max)}\" y2=\"${y(r*max)}\"/><text x=\"68\" y=\"${y(r*max)+4}\" text-anchor=\"end\">${escape(format(r*max))}</text>`).join('')}";
const GRID_NEW = "${Array.from({length:ticks+1},(g,i)=>`<line x1=\"${left}\" x2=\"${right}\" y1=\"${y(step*i)}\" y2=\"${y(step*i)}\"/><text x=\"68\" y=\"${y(step*i)+4}\" text-anchor=\"end\">${escape(format(step*i))}</text>`).join('')}";
if (!text.includes(GRID_OLD)) throw Error('总览柱状图网格锚点未命中');
text = text.replace(GRID_OLD, GRID_NEW);

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
