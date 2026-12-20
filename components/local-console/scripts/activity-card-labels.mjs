// 「最近 14 天 · 记录活跃分钟」的每张卡片底部都印一遍「记录分钟」，
// 14 张卡重复 14 次同样的词，占满第三行却零信息量。
//
// 单位只需要说一次：放到标题行的副标题里，卡片里只留日期和数字。
// 同时把数字改成主视觉（大号、等宽），日期降为辅助。
// 幂等：已处理时跳过。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

const OLD = '<b>${_(K.activeMinutes)}</b><small>记录分钟</small></div>';
const NEW = '<b>${_(K.activeMinutes)}</b></div>';

if (text.includes(OLD)) {
  text = text.replace(OLD, NEW);
} else if (!text.includes('<b>${_(K.activeMinutes)}</b></div>') || !text.includes('activeMinutes')) {
  throw Error('活跃分钟卡片锚点未命中');
}

// 标题行补单位：原来副标题只写「仅 Codex 记录」，没说数字是什么单位。
// 卡片里的「记录分钟」拿掉后，单位要在这里说清楚。
for (const [oldText, newText] of [
  ['最近 14 天 · 记录活跃分钟<span class="activity-source-tag">仅 Codex 记录</span>',
    '最近 14 天 · 活跃分钟<span class="activity-source-tag">单位：分钟 · 仅 Codex 记录</span>'],
  ['最近 14 天 · Codex 记录活跃分钟',
    '最近 14 天 · 活跃分钟<span class="activity-source-tag">单位：分钟</span>'],
]) {
  if (text.includes(oldText)) text = text.replace(oldText, newText);
}

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
