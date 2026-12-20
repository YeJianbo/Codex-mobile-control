// 统计页「工具」视图里，Codex 区块先排工具排名、再放四张汇总卡，
// 其它 harness（由 ui/harness-statistics.js 的 renderTools 渲染）是卡片在前、
// 排名在后。同一页两种顺序，滚动时读法要切换。
//
// 统一成「汇总卡 → 排名」：卡片给规模，排名给分布。顺带去掉只有 Codex
// 才有一句「条形按调用次数的平方根缩放…」——同一张图在别的 harness 下
// 没有这句，读者会以为缩放规则不同；缩放是几处共用的实现细节。
//
// 幂等：已应用时跳过。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

const OLD = '</div><p class="analytics-note">条形按调用次数的平方根缩放，便于看清长尾；右侧为真实次数。</p>`,p=Z9([["调用总数",u.toolCalls],["读取 / 检索",u.reads],["写入 / 编辑",u.writes],["执行调用",u.commands]])}';
const NEW = '</div>`,p=Z9([["调用总数",u.toolCalls],["读取 / 检索",u.reads],["写入 / 编辑",u.writes],["执行调用",u.commands]]),m=p+m,p=""}';

if (text.includes(OLD)) {
  text = text.replace(OLD, NEW);
} else if (text.includes(',m=p+m,p=""}')) {
  console.log(JSON.stringify({file: 'dist/app.js', already: true}));
  process.exit(0);
} else {
  throw Error('工具视图排名顺序锚点未命中');
}

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', changed: text !== before}));
