// 接入页「公网地址」输入框补 aria-label 与 title。
//
// 这个字段的值是完整 URL（含随机路径），输入框只有 400px 宽，
// 长地址会被 text-overflow:ellipsis 截掉后半段。凭 placeholder 也读不出
// 完整值，title 让悬停能看到全文，aria-label 让读屏能报字段名。
// 幂等：已经加过就不再改。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

const OLD = 'placeholder="https://phone.example.com" autocomplete="url"></label>';
const NEW = 'placeholder="https://phone.example.com" autocomplete="url" aria-label="公网地址" title="${m9(n.publicUrl)}"></label>';

if (text.includes(OLD)) text = text.replace(OLD, NEW);
// 模板变量名可能随 vendor 升级变化，用正则兜一次。
const RE = /(<input name="publicUrl"[^>]*?autocomplete="url")(?! aria-label="公网地址")>/;
if (RE.test(text)) text = text.replace(RE, '$1 aria-label="公网地址" title="${m9(n.publicUrl)}">');

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
