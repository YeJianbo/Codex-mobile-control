// 扩展页的技能描述用一个正则从 SKILL.md 里抠：
//   `description:\s*["']?([^\r\n"']+)`
// 它只认「描述和值在同一行」的写法。SKILL.md 的 frontmatter 是 YAML，
// 长描述普遍写成折叠块：
//   description: >
//     Build consistent character designs ...
//   description: |
//     ...
// 于是 `([^\r\n"']+)` 只匹配到 `>` 本身，卡片上就显示一个「>」。
// character-design、cinematography 等几个技能现在就是这样。
//
// 换成按行解析：先取 `description:` 后面的内容，如果只有 `>` / `|`
// 或为空，就继续吞后续缩进行，按 YAML 折叠规则用空格连接。
// 纯字符串处理，不引入 YAML 依赖。
import fs from 'node:fs';

const file = new URL('../src/store.mjs', import.meta.url);
let text = fs.readFileSync(file, 'utf8');
const before = text;

const START = "const skills=[];const visited=new Set();";
const END = "),0);return {mcp,skills";

const i = text.indexOf(START);
const j = text.indexOf(END, i);
if (i < 0 || j < 0) throw Error('store.mjs extensions 技能扫描段未命中');

const SEGMENT = String.raw`const skills=[];const visited=new Set();
 // SKILL.md 的 frontmatter 是 YAML：description 可能是单行、
 // 带引号的单行、或是 > / | 折叠块（值写在后续缩进行）。
 // 只认单行会把这些技能描述解析成一个「>」。
 const readField=(src,key)=>{
  const lines=src.split(/\r?\n/);
  for(let n=0;n<lines.length;n+=1){
   const hit=lines[n].match(new RegExp('^'+key+':\\s*(.*)$'));
   if(!hit)continue;
   const inline=hit[1].trim();
   // 折叠块：只有 > 或 | 一个符号，正文在下面的缩进行里。
   if(inline==='>'||inline==='|'||inline==='')  {
    const parts=[];
    for(let m=n+1;m<lines.length;m+=1){
     const line=lines[m];
     if(!/^\s+\S/.test(line))break;
     parts.push(line.trim());
    }
    return parts.join(inline==='|'?'\n':' ').trim();
   }
   return inline.replace(/^["']/,'').replace(/["']$/,'').trim();
  }
  return '';
 };
 const walk=(dir,depth)=>{if(depth>4||skills.length>250)return;let real;try{real=fs.realpathSync(dir);if(visited.has(real))return;visited.add(real);}catch{return;}const entry=path.join(dir,'SKILL.md');if(fs.existsSync(entry)){const s=fs.readFileSync(entry,'utf8').slice(0,6000);skills.push({name:readField(s,'name')||path.basename(dir),description:readField(s,'description'),path:entry});return;}for(const d of fs.readdirSync(dir,{withFileTypes:true})){if(d.name==='node_modules'||d.name==='.git')continue;if(d.isDirectory()||d.isSymbolicLink())walk(path.join(dir,d.name),depth+1);}};
 `;

text = text.slice(0, i) + SEGMENT + text.slice(j);
if (text !== before) fs.writeFileSync(file, text);
console.log(JSON.stringify({file: 'src/store.mjs', changed: text !== before}));
