// 网络层异常（`Failed to fetch`、`NetworkError`、超时）从 fetch 的 reject
// 直接冒到界面上，是一串英文，用户看不懂也不知道该做什么。
//
// 在 toast 的统一出口 `L()` 里做一次映射：连接类、超时、取消三类给出
// 可操作的中文提示，其余原样透出（业务错误本来就是中文）。
//
// 幂等：已应用时跳过。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

const OLD = 'function L(e,t=!1){B("#toast").textContent=e,';
const NEW =
  'function lcErrText(e){const s=String(e||"");'
  + 'if(/^failed to fetch|networkerror|load failed/i.test(s))return "连接本地网关失败，请确认服务在运行后重试";'
  + 'if(/timeout|timed out/i.test(s))return "请求超时，请稍后重试";'
  + 'if(/aborted|abort/i.test(s))return "请求已取消";'
  + 'return s||"操作失败"}'
  + 'function L(e,t=!1){e=lcErrText(e);B("#toast").textContent=e,';

if (text.includes(OLD)) {
  text = text.replace(OLD, NEW);
} else if (!text.includes('function lcErrText(')) {
  throw Error('toast 错误文案锚点未命中');
}

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
