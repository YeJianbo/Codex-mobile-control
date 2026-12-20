// 统计页的请求失败会记进 `failed` 缓存（按 tab+范围+筛选项做 key），
// 但成功返回时只写数据和缓存，从不删这个错误记录。
//
// 后果：某次请求偶发失败（服务重启、连接瞬断）之后，同一个筛选组合
// 即使重新拉到数据，界面仍然显示「Failed to fetch」+「重新读取」，
// 直到用户切换到一个从没失败过的组合。会话页和改动页现在就是这样。
//
// 修法：每次成功写入数据的地方，同步删掉该 key 的错误。
// 幂等：已应用时跳过。
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const file = process.argv[2] ? path.resolve(process.argv[2]) : fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

// 成功路径统一是「写 d9 缓存」，在它前面清错误。
const OLD = 'd9.set(e,h9)';
const NEW = 'W9.delete(e),d9.set(e,h9)';

if (text.includes(OLD) && !text.includes('W9.delete(e),d9.set(e,h9)')) {
  text = text.split(OLD).join(NEW);
} else if (!text.includes('W9.delete(e),d9.set(e,h9)')) {
  throw Error('统计缓存写入锚点未命中');
}

const emptyTokenSummary = 'function Z3(e,t){if(!e?.totals)';
const pendingTokenSummary = 'function Z3(e,t){if(!e?.totals||e.freshness?.state==="building")';
if (text.includes(emptyTokenSummary)) {
  text = text.replace(emptyTokenSummary, pendingTokenSummary);
} else if (!text.includes(pendingTokenSummary)) {
  throw Error('Token 统计初始状态锚点未命中');
}

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
