// 扩展页底部挂着一份「Subagents」面板，内容是 `buildS3` 被包装后追加的
// 子代理角色列表（默认子代理 + 4 个角色，只有「设置」，不能新增）。
//
// 它和侧栏的「子代理」页重复：那一页是独立模块 subagent-management.js，
// 有 9 个配置、能搜索、能新增、能编辑。留着这一份只会让人以为子代理
// 有两套配置，而且两边显示的条目数还不一样（4 项 vs 9 个配置）。
//
// 这里把 `S3 = function(){ return u1() + c1() }` 的包装撤掉，恢复成扩展页
// 自己的内容。`c1` 函数体保留在包里（无人调用），不动其他锚点。
//
// 幂等：包装不存在时直接跳过。
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = fileURLToPath(new URL('../dist/app.js', import.meta.url));
let text = fs.readFileSync(file, 'utf8');
const before = text;

// vendor 里是一行，变量名可能随压缩变化；用结构而不是固定名字匹配。
const WRAP = /var (\w+)=S3;S3=function\(\)\{return \1\(\)\+c1\(\)\};/;
const hit = text.match(WRAP);

if (hit) {
  text = text.replace(WRAP, '');
} else if (!/<h3>Subagents<\/h3>/.test(text)) {
  // 已经处理过，或者上游换了写法，不静默通过——让构建报出来。
  if (!text.includes('<h3>Subagents</h3>')) {
    console.log(JSON.stringify({file: 'dist/app.js', already: true}));
    process.exit(0);
  }
  throw Error('扩展页的 Subagents 包装锚点未命中，上游可能换了写法');
}

if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'dist/app.js', removed: text !== before}));
