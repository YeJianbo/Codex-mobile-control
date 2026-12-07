// `dist/` is the shipped console frontend, not the output of a local build
// (see README: this component has no standalone frontend project). So a
// "build" here means: check the shipped bundle is intact, then re-apply the
// repository's post-release patches. A vendor upgrade replaces `dist/`, which
// silently drops those patches; running this restores them.
//
// `--check` verifies without writing.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root=path.dirname(fileURLToPath(import.meta.url));
const dist=path.join(root,'dist');
const check=process.argv.includes('--check');

// `dist/` is a vendor bundle that is almost never committed, so every UI change
// made here lives only on disk. A `git checkout dist/app.js` — done to reset a
// patch anchor — silently reverts months of work, and the only sign is that the
// page looks older. That happened twice (2026-11-11 15:30 and 2026-11-12).
//
// Counting a marker is the cheapest way to notice. The 11-08 bundle has 模型用量
// twice and 执行器用量 once; the shipped layout has 模型用量 six times and no
// 执行器用量 ranking card at all. A count threshold, not mere presence — both
// strings exist in both bundles, so `includes` would pass on the old one.
// Failing the build is deliberate: a silent revert costs far more than a red one.
const LAYOUT_MARKERS={
  min:{'模型用量':6},
  absent:['执行器用量'],
};

// Keep a timestamped copy of the pre-build bundle. Restoring a known-good
// version then costs one `cp` instead of an archaeology session.
const backupDir=path.join(root,'..','..','.tmp','console-dist-backup');
function backup(file){
  try{
    fs.mkdirSync(backupDir,{recursive:true});
    const stamp=new Date().toISOString().replace(/[:.]/g,'-');
    fs.copyFileSync(file,path.join(backupDir,`${path.basename(file)}.${stamp}`));
  }catch(error){
    console.warn(`备份 ${path.basename(file)} 失败：${error.message}`);
  }
}

function assertLayout(text){
  const count=marker=>text.split(marker).length-1;
  const thin=Object.entries(LAYOUT_MARKERS.min)
    .map(([marker,minimum])=>({marker,minimum,found:count(marker)}))
    .filter(entry=>entry.found<entry.minimum);
  const reverted=LAYOUT_MARKERS.absent.filter(marker=>text.includes(marker));
  if(thin.length||reverted.length){
    throw Error('dist/app.js 布局已被回退到旧版本（'
      +(thin.length?thin.map(e=>`${e.marker} 只有 ${e.found} 处，应为 ${e.minimum}`).join('、'):'')
      +(thin.length&&reverted.length?'；':'')
      +(reverted.length?`出现了旧版的 ${reverted.join('、')}`:'')
      +'）。请从 .tmp/console-dist-backup/ 恢复最近的正确版本再重放补丁，不要用 git checkout 重置锚点。');
  }
}

// Files the gateway serves from /manage; a delivery that loses one is broken.
const shipped=['index.html','app.js','app.css','management.css','request-records.js','request-records.css',
  'console-panels.js','console-panels.css','console-management-ui.css','harness-statistics.js',
  'harness-switches.js','shell-banner.js','workflow-studio.js','workflow-studio.css','provider-panel.js','provider-panel.css','console-pages.css'];

// The workflow page is maintained as its own module; the vendor dist/ cannot
// be upgraded in place without these two files. Copy them before the shipped
// check so a fresh vendor refresh is repairable with one `npm run build`.
for(const name of ['workflow-studio.js','workflow-studio.css','provider-panel.js','provider-panel.css','console-pages.css']){
  const source=path.join(root,'ui',name),destination=path.join(dist,name);
  if(!fs.existsSync(source))throw Error('工作流前端源文件缺失：'+source);
  if(!check)fs.copyFileSync(source,destination);
}

// Post-release patches, applied in order. Each script is idempotent and throws
// when its anchor disappears, so a changed upstream bundle fails loudly instead
// of silently shipping without the patch.
const patches=[
  {file:'scripts/add-agent-usage-to-web.mjs',markers:['pi:"Pi",research:"自动科研 Agent"','function lcUsageModelKey(','function $t(e){return lcMergeUsageRows(e)}']},
  // One patch owns the whole brand resolver and icon table: LongCat, Muse and
  // the newer supplier marks used to be three scripts chained by each other's
  // output text, which broke on any reorder or partial rebuild.
  {file:'scripts/add-brand-logos.mjs',markers:['t.includes("glm")?"glm"','t.includes("hunyuan")?"hy"','t==="pi"?"pi":','pi:\'<svg','longcat:\'<svg','muse:\'<svg','minimax:\'<svg','step:\'<svg','moonshot:\'<svg','nvidia:\'<svg','xiaomi:\'<svg','ecnu:\'<svg','hy:\'<svg']},
  // Pi had no graphical provider/model editor at all: every change meant
  // hand-editing ~/.pi/agent/models.json. This patch owns the panel, its
  // render hook and its binder. The panel loads its own data because
  // /api/harnesses carries no pi section.
  {file:'scripts/add-pi-providers.mjs',markers:['piBind(e,t);','if(a==="pi")return piPanel();','function piCard(provider){']},
  // 模型与供应商页的界面整改：页面标题恢复可见层级、筛选与结果并到一张
  // 面板、每行只留「设为默认」和「更多」菜单、模型 ID 可读可复制。
  {file:'scripts/patch-console-model-ui.mjs',markers:['model-menu-trigger','data-copy-value','model-catalog-status']},
  // 总览的模型用量排名和统计页明细必须同口径：agy 的缓存读取不在 input 里，
  // 旧代码只加 input+output，gemini 的排名因此少了九成以上。
  {file:'scripts/patch-workbench-model-total.mjs',markers:['p3({totals:group},row.id).total']},
  // 工作流页：上层模型澄清/规划，计划落到可拖动步骤，再按顺序交给执行模型。
  // 页面主体在 ui/workflow-studio.js；补丁只挂导航、路由和挂载点。
  {file:'scripts/add-workflow-studio.mjs',markers:['workflows:["工作流","对话生成与执行"]','data-workflow-studio','window.workflowStudioBind?.']},
];

const missing=shipped.filter(name=>!fs.existsSync(path.join(dist,name)));
if(missing.length)throw Error('前端交付物缺少文件：'+missing.join('、'));

// Fail before patching, so a reverted bundle is caught even when the patches
// themselves would happily re-apply on top of the old layout.
assertLayout(fs.readFileSync(path.join(dist,'app.js'),'utf8'));

const before=fs.readFileSync(path.join(dist,'app.js'),'utf8');
if(!check)backup(path.join(dist,'app.js'));
let text=before;
for(const patch of patches){
  if(check){
    const stale=patch.markers.filter(marker=>!text.includes(marker));
    if(stale.length)throw Error(`${patch.file} 的补丁未应用，运行 npm run build 重放（缺少 ${stale.join('、')}）`);
    continue;
  }
  const result=spawnSync(process.execPath,[path.join(root,patch.file)],{cwd:root,encoding:'utf8'});
  if(result.status!==0)throw Error(`${patch.file} 失败：${(result.stderr||result.stdout||'').trim()}`);
  if(result.stdout.trim())console.log(result.stdout.trim());
  text=fs.readFileSync(path.join(dist,'app.js'),'utf8');
  const absent=patch.markers.filter(marker=>!text.includes(marker));
  if(absent.length)throw Error(`${patch.file} 执行后补丁仍缺失：${absent.join('、')}`);
}

// A patch could also reintroduce an old marker; check the final bundle too.
assertLayout(text);

// The page module must be loaded before app.js so the first render of
// #workflows finds its binder. Both assets are also served through /manage.
const indexText=fs.readFileSync(path.join(dist,'index.html'),'utf8');
for(const marker of ['href="/workflow-studio.css"','src="/workflow-studio.js"']){
  if(!indexText.includes(marker))throw Error('工作流页面入口未接入：缺少 '+marker+'，运行 npm run build 重放');
}
for(const name of ['workflow-studio.js','workflow-studio.css']){
  if(!fs.existsSync(path.join(dist,name)))throw Error('工作流前端交付物缺失：'+name);
}

// A bundle that no longer parses would break every management page.
const syntax=spawnSync(process.execPath,['--check',path.join(dist,'app.js')],{encoding:'utf8'});
if(syntax.status!==0)throw Error('dist/app.js 语法检查失败：'+(syntax.stderr||'').trim());

// Machine-readable delivery manifest: one data source for the gateway's
// /manage asset table (content types + sha256). consoleManagement.ts reads
// this file and warns when a served file no longer matches its hash.
const manifest={generatedAt:new Date().toISOString(),assets:{}};
for(const entry of fs.readdirSync(dist,{withFileTypes:true})){
  if(!entry.isFile()||!/^\.(js|mjs|css|html)$/.test(path.extname(entry.name)))continue;
  if(/\.bak-theme$|\.before-|\.tok$/.test(entry.name))continue;
  const bytes=fs.readFileSync(path.join(dist,entry.name));
  manifest.assets[entry.name]={contentType:{'.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.html':'text/html'}[path.extname(entry.name)],
    sha256:crypto.createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length};
}
fs.writeFileSync(path.join(dist,'manage-manifest.json'),JSON.stringify(manifest,null,1));

console.log(JSON.stringify({dist:'components/local-console/dist',files:shipped.length,patches:patches.length,
  appBytes:text.length,changed:text!==before,checked:check}));
