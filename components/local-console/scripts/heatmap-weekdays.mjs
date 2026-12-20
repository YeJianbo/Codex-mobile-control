// 热力图左侧只标了「一 / 三 / 五 / 日」四个星期标签，但网格是 7 行。
// 标签在 190px 高的容器里用 space-around 均匀分布，和 20px 的行高对不上，
// 于是「一」对齐了周一、「三」落在周二和三之间——看起来像错位。
//
// 补全 7 个标签，并让容器按行高排布（CSS 在 console-pages.css 里）。
// 幂等：已补全时跳过。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

const OLD = '<div class="usage-weekdays"><span>一</span><span>三</span><span>五</span><span>日</span></div>';
const NEW = '<div class="usage-weekdays"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div>';

if (text.includes(OLD)) {
  text = text.replace(OLD, NEW);
} else if (!text.includes('<span>二</span><span>三</span>')) {
  throw Error('热力图星期标签锚点未命中');
}

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
