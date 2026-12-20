// 统计页「会话」「改动」两个视图共用的柱状图 `C3` 有两个读数问题：
//
// 1. Y 轴直接把区间最大值四等分，刻度出现 609 / 1,218 / 1,826 / 2,435
//    这种数，读者要心算比例。改成 1 / 2 / 2.5 / 5 × 10^n 的整齐步长，
//    顶部刻度向上取到步长的整数倍。
// 2. 时间范围只覆盖一天时，1040px 的绘图宽度全给一根柱子，柱子变成
//    一整块色面，看不出是「一天」。槽宽上限 110px，剩余宽度左右均分，
//    日期标签也随之居中。
//
// 幂等：已应用时跳过。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

const START = 'function C3(e,t,a,n=!0){';
const END = 'var f3=';
const NEW = String.raw`function C3(e,t,a,n=!0){
 // 刻度步长取整到 1/2/2.5/5 × 10^n，顶部抬到步长的整数倍。
 const rawMax=Math.max(1,...e.map(l=>n?t.reduce((i,o)=>i+(l[o]||0),0):Math.max(...t.map(i=>l[i]||0))));
 // 候选步长取 1/2/2.5/5 × 10^n，挑刻度条数最接近 4 的那一档（允许 3..7 条），
 // 顶部就是步长的整数倍，标签自然落在 500/1,000/1,500 这类数上。
 const cands=[];
 for(const p of [1,10,100,1e3,1e4,1e5,1e6])for(const k of [1,2,2.5,5]){
  const st=k*p,tk=Math.ceil(rawMax/st);
  if(Number.isInteger(st)&&tk>=3&&tk<=7)cands.push({st,tk});
 }
 cands.sort((a,b)=>Math.abs(a.tk-4)-Math.abs(b.tk-4)||a.st-b.st);
 const {st:step,tk:ticks}=cands[0]||{st:1,tk:1};
 const s=step*ticks;
 // 一两天的时间范围内，完整绘图宽度只放一根柱子会成为纯色块；限制槽宽并居中。
 // 上限 200 让单日柱的宽高比约 1:1.5，仍能读出「一根柱」而不是一条线。
 const slot=Math.min(1040/Math.max(e.length,1),200),left=60+(1040-slot*e.length)/2;
 return ` + '`' + String.raw`<svg class="analytics-bars" viewBox="0 0 1140 315" role="img" aria-label="` + '${a.join("、")}' + String.raw`按日期分布">` + '${Array.from({length:ticks+1},(gridIdx,gridL)=>`<line x1="60" x2="1100" y1="${250-gridL*210/ticks}" y2="${250-gridL*210/ticks}" class="chart-grid"/><text x="50" y="${254-gridL*210/ticks}" text-anchor="end" class="chart-label">${_(step*gridL)}</text>`).join("")}' + '${e.map((l,i)=>{let o=250;return t.map((d,u)=>{let c=(l[d]||0)/s*210;return o=n?o-c:250-c,`<rect x="${left+i*slot+slot*.15+(n?0:u*slot*.7/t.length)}" y="${o}" width="${Math.max(2,n?slot*.7:slot*.65/t.length)}" height="${c}" class="analytics-series-${u}"><title>${F(l.date)} · ${a[u]} ${_(l[d])}</title></rect>`}).join("")+(i%Math.max(1,Math.ceil(e.length/7))===0?`<text x="${left+(i+.5)*slot}" y="285" text-anchor="middle" class="chart-label">${l.date.slice(5).replace("-","/")}</text>`:"")}).join("")}' + String.raw`</svg><div class="analytics-legend">` + '${a.map((l,i)=>`<span class="analytics-key-${i}">● ${l}</span>`).join("")}' + String.raw`</div>` + '`' + String.raw`
}
`;

if (text.includes('gridL') && text.includes(',200)')) {
  console.log(JSON.stringify({file: 'dist/app.js', already: true}));
  process.exit(0);
}

// 上一版补丁（写着 const step=Math.max 的那版）已在线，整段函数照样能被
// START/END 锚点框住，重新替换即可，不需要单独回滚。
const start = text.indexOf(START);
const end = text.indexOf(END, start);
if (start < 0 || end < 0) throw Error('统计页柱状图 C3 锚点未命中');

text = text.slice(0, start) + NEW + text.slice(end);
if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
