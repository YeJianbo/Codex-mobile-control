// 扩展页的 Skills 图标：原来每个都是硬编码的字母 "S"，
// 96 个技能看起来一样。改成取技能名首字母，并按名字算一个稳定的色相，
// 同一个技能每次渲染颜色一致，不同技能之间能区分。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

// 锚点：拼技能卡片的模板字符串。
const OLD = '<article><span class="skill-mark">S</span><div><b>${h(e.name)}</b><p>${h(e.description)}</p></div></article>';

// 首字母取第一个字母或汉字；色相用名字的字符和取模，落在 8 个预设底色里。
// 预设色都比纯 HSL 环形取值柔和，和白底卡片不冲突。
const NEW = '<article><span class="skill-mark" data-hue="${skillHue(e.name)}">${skillInitial(e.name)}</span><div><b>${h(e.name)}</b><p>${h(e.description)}</p></div></article>';

if (!text.includes(OLD) && !text.includes('data-hue="${skillHue(')) {
  throw Error('扩展页技能卡片的锚点已变，找不到 skill-mark 模板');
}
if (text.includes(OLD)) text = text.replace(OLD, NEW);

// 注入两个纯函数，放在技能列表渲染所在的模块作用域里。
// 挂在已存在的 lcUsageModelKey 之前，那里是同一个打包作用域。
const HELPER = `function skillInitial(name){
  const s=String(name||'').replace(/^[^\\p{L}\\p{N}]+/u,'');
  return (s.match(/\\p{L}|\\p{N}/u)?.[0]||'?').toUpperCase();
}
function skillHue(name){
  const s=String(name||'');
  let h=0;
  for(let i=0;i<s.length;i++)h=(h*31+s.charCodeAt(i))>>>0;
  return h%8;
}
`;
if (!text.includes('function skillHue(')) {
  const anchor = 'function lcUsageModelKey(value){';
  if (!text.includes(anchor)) throw Error('找不到注入纯函数的位置');
  text = text.replace(anchor, HELPER + anchor);
}

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
