// 统计页的两个交互问题：
//
// 1) 刷新后回到「活跃趋势」。`l9`（当前分类）初始是硬编码的 "activity"，
//    每次进页面都要重新点一次「Token」。改成从 localStorage 读上次停留的
//    分类，没有记录时回退到 tokens —— 数据页最常看的是用量，不是热力图。
//
// 2) 时间范围默认「本周」。本周从周一开始，周一看只有一天数据、周一早上
//    几乎是空的。改成默认「今日」：打开就能看到当前在用的量，需要更长
//    周期时自己切。同样记住上次选择，切过「本月」的人下次进来还是本月。
//
// 两个值都只在统计页内有效，不跨路由污染。
// 幂等：已应用时跳过。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

// 初始值：l9="activity" 是首个 var 声明里的，用它做锚点。
const OLD_INIT = 'var h9=null,l9="activity",F9="week",';
const NEW_INIT =
  'var lcStatTab=(()=>{try{const v=localStorage.getItem("cmc.statTab");return v||"tokens"}catch{return "tokens"}})(),'
  + 'lcStatRange=(()=>{try{const v=localStorage.getItem("cmc.statRange");return v||"today"}catch{return "today"}})(),'
  + 'h9=null,l9=lcStatTab,F9=lcStatRange,';

if (text.includes(OLD_INIT)) {
  text = text.replace(OLD_INIT, NEW_INIT);
} else if (!text.includes('lcStatTab=')) {
  throw Error('统计页默认值锚点未命中');
}

// 切换时写回。两个写回点：分类切换、范围切换。
const OLD_TAB = 'l9=a.dataset.tab,B9().catch(';
const NEW_TAB = 'l9=a.dataset.tab;try{localStorage.setItem("cmc.statTab",l9)}catch{}B9().catch(';
if (text.includes(OLD_TAB)) {
  text = text.replace(OLD_TAB, NEW_TAB);
} else if (!text.includes('cmc.statTab",l9')) {
  throw Error('分类切换锚点未命中');
}

const OLD_RANGE = 'F9=a.dataset.range,F9==="custom"';
const NEW_RANGE = 'F9=a.dataset.range;try{localStorage.setItem("cmc.statRange",F9)}catch{}F9==="custom"';
if (text.includes(OLD_RANGE)) {
  text = text.replace(OLD_RANGE, NEW_RANGE);
} else if (!text.includes('cmc.statRange",F9')) {
  throw Error('范围切换锚点未命中');
}

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
