// Re-apply every supplier mark and the model-brand resolver to the checked-in
// console bundle.
//
// `dist/app.js` is a vendor artifact with no local source for these tables, so a
// rebuild drops everything here. Problems fixed:
//   1. GLM resolved to the ZCode key, so every GLM row showed ZCode's boxed Z
//      instead of Zhipu's mark.
//   2. MiniMax, Step, Moonshot, NVIDIA and Xiaomi models had no icon at all and
//      fell through to the text fallback.
//   3. LongCat and Muse were added by separate patches that each anchored on the
//      previous one's text. One rebuild or reorder broke the chain, so this
//      script owns the whole resolver body instead of patching it in pieces.
// Idempotent: running it twice changes nothing.
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const file=fileURLToPath(new URL('../dist/app.js',import.meta.url));
const marksSource=fileURLToPath(new URL('./brand-logos.json',import.meta.url));
const longcatSource=fileURLToPath(new URL('./longcat-brand.json',import.meta.url));

let text=fs.readFileSync(file,'utf8');
const marks={...JSON.parse(fs.readFileSync(marksSource,'utf8'))};

// LongCat's official mark is a fill drawing on a 36x36 grid; the JSON keeps the
// two paths so the 36-unit viewBox stays intact.
const longcatPaths=JSON.parse(fs.readFileSync(longcatSource,'utf8'));
marks.longcat='<svg class="brand-icon" viewBox="0 0 36 36" aria-hidden="true"><g transform="translate(0 0.48)">'
  +longcatPaths.map(path=>`<path fill="currentColor"${path.even?' fill-rule="evenodd"':''} d="${path.d}"/>`).join('')
  +'</g></svg>';

// One canonical chain. Order matters: the ecnu/qwen aliases and exact-id checks
// must win before the loose substring matches, and a supplier's own mark must be
// matched before the harness fallback. GLM is Zhipu, not ZCode.
const resolver=`function Be(e){let t=String(e||"").toLowerCase();return /(^|[/:"])ecnu(?:-plus|-max)?($|[/"])/.test(t)?"ecnu":t.split("::").at(-1)==="ecnu-plus"||t.includes("qwen")?"qwen":t.split("::").at(-1)==="ecnu-max"||t.includes("deepseek")?"deepseek":t.includes("hermes")?"hermes":t.includes("gpt")||t.includes("openai")||t.includes("codex")?"openai":t.includes("claude")?"claude":t.includes("gemini")||t.includes("gemma")?"gemini":t.includes("grok")?"grok":t.includes("glm")?"glm":/^hy[0-9]/.test(t.split("::").at(-1).split("/").at(-1))||t.includes("hunyuan")?"hy":t.includes("longcat")?"longcat":t.includes("muse")?"muse":t.includes("minimax")?"minimax":t.includes("nemotron")?"nvidia":t.includes("mimo")?"xiaomi":t.includes("moonshot")?"moonshot":t.includes("step-")?"step":""}`;

let changed=false;
const resolverStart=text.indexOf('function Be(e){');
if(resolverStart<0)throw Error('未找到模型品牌解析函数');
const resolverEnd=text.indexOf('function ht(e){',resolverStart);
if(resolverEnd<0)throw Error('未找到模型品牌解析函数的结束位置');
if(text.slice(resolverStart,resolverEnd)!==resolver){
  text=text.slice(0,resolverStart)+resolver+text.slice(resolverEnd);
  changed=true;
}

// Harness identity is independent from model branding: Pi running DeepSeek
// keeps the Pi mark in the source column and DeepSeek in the model column.
const harnessStart=text.indexOf('function ht(e){');
const harnessEnd=text.indexOf('function Ne(e,',harnessStart);
if(harnessStart<0||harnessEnd<0)throw Error('未找到执行器品牌解析函数');
const harness=text.slice(harnessStart,harnessEnd);
if(!harness.includes('t==="pi"?"pi":')){
  const anchor='return t.includes("opencode")';
  if(!harness.includes(anchor))throw Error('执行器品牌解析函数的 Pi 补丁锚点未找到');
  text=text.slice(0,harnessStart)+harness.replace(anchor,'return t==="pi"?"pi":t.includes("opencode")')+text.slice(harnessEnd);
  changed=true;
}

// The icon table holds one entry per brand key. Muse and LongCat may already be
// present as older placeholders; replace those in place rather than duplicating.
const tableStart=text.indexOf('var ft={');
if(tableStart<0)throw Error('品牌图标表未找到');
const tableEnd=text.indexOf('};',tableStart);
if(tableEnd<0)throw Error('品牌图标表结束位置未找到');
let table=text.slice(tableStart+'var ft={'.length,tableEnd);
for(const [key,svg] of Object.entries(marks)){
  const entry=`${key}:'${svg}'`;
  const existing=new RegExp(`(^|,)${key}:'<svg[\\s\\S]*?<\\/svg>'`).exec(table);
  if(existing){
    if(existing[0].includes(svg))continue;
    table=table.slice(0,existing.index)+existing[1]+entry+table.slice(existing.index+existing[0].length);
    changed=true;
  }else{
    table=(table?table+',':'')+entry;
    changed=true;
  }
}
if(changed){
  text=text.slice(0,tableStart+'var ft={'.length)+table+text.slice(tableEnd);
  fs.writeFileSync(file+'.pending',text);
  fs.renameSync(file+'.pending',file);
}
const keys=['pi','glm','longcat','muse','minimax','step','moonshot','nvidia','xiaomi','ecnu','hy'];
console.log(JSON.stringify({file:'dist/app.js',resolver:text.includes(resolver),
  icons:keys.filter(key=>text.includes(`${key}:'<svg`)),changed}));
