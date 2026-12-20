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
import esbuild from 'esbuild';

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
  'harness-switches.js','shell-banner.js','workflow-studio.js','workflow-studio.css','remote-mcp.js','remote-mcp.css',
  'global-activity.js','global-activity.css',
  'provider-panel.js','provider-panel.css','console-pages.css','service-icons.js'];

// The workflow and Remote MCP pages are maintained as their own modules; the
// vendor dist/ cannot be upgraded in place without these files. Copy them
// before the shipped check so a fresh vendor refresh is repairable with one
// `npm run build`.
//
// workflow-studio.js is bundled instead of copied: it imports the run graph
// module (and through it @dagrejs/dagre). /manage still serves the one existing
// /workflow-studio.js path, and workflow-studio.css still carries all page
// styles, so no new static route is added.
const bundledPages=new Set(['workflow-studio.js']);
for(const name of ['workflow-studio.js','workflow-studio.css','remote-mcp.js','remote-mcp.css','global-activity.js','global-activity.css','provider-panel.js','provider-panel.css','console-pages.css','service-icons.js','harness-statistics.js']){
  const source=path.join(root,'ui',name),destination=path.join(dist,name);
  if(!fs.existsSync(source))throw Error('工作流前端源文件缺失：'+source);
  if(!bundledPages.has(name)&&!check)fs.copyFileSync(source,destination);
}

const bundleOptions={
  entryPoints:[path.join(root,'ui','workflow-studio.js')],
  bundle:true,
  format:'esm',
  platform:'browser',
  target:'es2022',
  write:false,
  logLevel:'silent',
  jsx:'automatic',
  define:{'process.env.NODE_ENV':'"production"'},
  plugins:[{
    name:'zcode-workflow-alias',
    setup(build){
      const vendor=path.join(root,'ui','workflow-zcode');
      const vendorRoot=path.join(root,'ui','vendor','zcode-workflow');
      const shims={
        '@/i18n/IntlProvider.js':path.join(vendor,'intl.tsx'),
        '@/lib/zcodeSessionProjection.js':path.join(vendor,'session-projection.ts'),
        '@/v4/composer/modelTriggerDisplay.js':path.join(vendor,'model-trigger.ts'),
        '@zcode/shared/zcode-protocol-v4':path.join(vendor,'shared-protocol.ts'),
      };
      build.onResolve({filter:/^@zcode\/shared\/zcode-protocol-v4$/},(args)=>({path:shims[args.path]}));
      build.onResolve({filter:/^@\//},(args)=>{
        if(shims[args.path])return{path:shims[args.path]};
        const base=path.join(vendorRoot,args.path.slice(2));
        for(const cand of [base,base.replace(/\.js$/,'.tsx'),base.replace(/\.js$/,'.ts')]){
          try{if(fs.existsSync(cand)&&fs.statSync(cand).isFile())return{path:cand};}catch{}
        }
        return null;
      });
      // vendor 内 NodeNext 风格的相对导入（./x.js 实际是 ./x.ts/.tsx）。
      build.onResolve({filter:/^\.\.?\/.*\.js$/},(args)=>{
        if(!args.importer.includes('zcode-workflow')&&!args.importer.includes('workflow-zcode'))return null;
        const base=path.join(path.dirname(args.importer),args.path);
        for(const cand of [base.replace(/\.js$/,'.tsx'),base.replace(/\.js$/,'.ts')]){
          try{if(fs.existsSync(cand)&&fs.statSync(cand).isFile())return{path:cand};}catch{}
        }
        return null;
      });
    },
  }],
  // Dagre's MIT notice is a legal comment; keeping it inline keeps the
  // bundled file self-contained about its third-party license.
  legalComments:'inline',
};
const pageBundle=await esbuild.build(bundleOptions);
const bundledJs=pageBundle.outputFiles[0].text;
const bundledJsPath=path.join(dist,'workflow-studio.js');
if(check){
  if(!fs.existsSync(bundledJsPath)||fs.readFileSync(bundledJsPath,'utf8')!==bundledJs)throw Error('dist/workflow-studio.js 不是最新的打包产物，运行 npm run build');
}else{
  fs.writeFileSync(bundledJsPath,bundledJs);
}

// The run graph styles live in their own module file but ship inside the
// existing page stylesheet: index.html keeps one /workflow-studio.css request.
const mergedCss=fs.readFileSync(path.join(root,'ui','workflow-studio.css'),'utf8').replace(/\s+$/,'')+ '\n\n'
  +'/* workflow-run-graph.css — 运行图样式，随工作流页一起交付。 */\n'
  +fs.readFileSync(path.join(root,'ui','workflow-run-graph.css'),'utf8').replace(/\s+$/,'')+'\n\n'
  +'/* workflow-zcode.css — ZCode 官方 wf-* 样式（Apache-2.0，上游 82a618d），随工作流页一起交付。 */\n'
  +fs.readFileSync(path.join(root,'ui','workflow-zcode.css'),'utf8').replace(/\s+$/,'')+'\n';
const mergedCssPath=path.join(dist,'workflow-studio.css');
if(check){
  if(!fs.existsSync(mergedCssPath)||fs.readFileSync(mergedCssPath,'utf8')!==mergedCss)throw Error('dist/workflow-studio.css 不是最新的合并样式，运行 npm run build');
}else{
  fs.writeFileSync(mergedCssPath,mergedCss);
}

// Post-release patches, applied in order. Each script is idempotent and throws
// when its anchor disappears, so a changed upstream bundle fails loudly instead
// of silently shipping without the patch.
const patches=[
  {file:'scripts/patch-statistics.mjs',markers:['请求明细保留期限','保留天数','到期后只保留用量汇总','请求明细保留期限已设为','保存设置','lcShareArc(t9/100,v)','lcShareArc(C/100,f/100)'],absentAfter:['????','circle[data-share]']},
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
  // ChatGPT 授权卡片：25818 经本机后端转发到网关的 /api/pi/openai/*，
  // 与网关控制台同一套状态机；只在本机页面显示。
  {file:'scripts/add-pi-openai-auth.mjs',markers:['function piOpenAICard(){','function piOpenAIBind(','data-pi-openai-auth','piOpenAIBind(section,api,reload,note)']},
  // 模型与供应商页的界面整改：页面标题恢复可见层级、筛选与结果并到一张
  // 面板、每行只留「设为默认」和「更多」菜单、模型 ID 可读可复制。
  {file:'scripts/patch-console-model-ui.mjs',markers:['model-menu-trigger','data-copy-value','model-catalog-status']},
  // 总览的模型用量排名和统计页明细必须同口径：agy 的缓存读取不在 input 里，
  // 旧代码只加 input+output，gemini 的排名因此少了九成以上。
  {file:'scripts/patch-workbench-model-total.mjs',markers:['p3({totals:group},row.id).total']},
  // 工作流页：上层模型澄清/规划，计划落到可拖动步骤，再按顺序交给执行模型。
  // 页面主体在 ui/workflow-studio.js；补丁只挂导航、路由和挂载点。
  {file:'scripts/add-workflow-studio.mjs',markers:['workflows:["工作流","对话生成与执行"]','data-workflow-studio','window.workflowStudioBind?.']},
  // 远程 MCP 页：只列出已开放目录与权限，添加走已登记项目下拉。
  // 页面主体在 ui/remote-mcp.js；补丁只挂导航、路由和挂载点。
  {file:'scripts/add-remote-mcp.mjs',markers:['remoteMcp:["远程 MCP","Gemini 应用接入"]','data-remote-mcp','window.remoteMcpBind?.']},
  // 全局活动页：侧栏一项汇总正在运行的 ZCode 工作流、工作流运行和会话，
  // 点开一条才读它的消息。页面主体在 ui/global-activity.js，页面自己挂载。
  {file:'scripts/add-global-activity.mjs',markers:['activity:["活动","运行中的任务"]','data-global-activity']},
  // harness-rail.js 原本内联了 8 个 harness 的 svg，与 service-icons.js 重复。
  // 这个补丁删掉内联表、改走共享模块。它改的是 harness-rail.js 而不是 app.js，
  // 所以下面用 verifyFile 指定要校验的文件。
  {file:'scripts/unify-harness-icons.mjs',markers:["from './service-icons.js'",'serviceIcon(LABELS[option.value]'],verifyFile:'harness-rail.js'},
  // 扩展页 96 个技能原来都是同一个硬编码的 "S"，改成首字母 + 按名字取色的图标。
  {file:'scripts/skill-marks.mjs',markers:['data-hue="${skillHue(','function skillHue(']},
  // 接入页公网地址输入框补 aria-label 与 title：值是很长的 URL，
  // 输入框装不下会被省略号截断，title 让悬停能看全文。
  {file:'scripts/access-url-a11y.mjs',markers:['aria-label="公网地址"']},
  // 扩展页底部挂着一份只有「设置」、不能新增的 Subagents 列表，和侧栏
  // 「子代理」页（独立模块，可搜索可新增）重复。撤掉这层包装。
  // 包装撤掉后 `S3=function(){return u1()+c1()}` 不应再出现。
  {file:'scripts/drop-extension-subagents.mjs',markers:[],absentAfter:['S3=function(){return u1()+c1()}']},
  // 统计页记住上次停留的分类与时间范围；首次进入默认 Token + 今日
  // （原来的「活跃趋势 + 本周」在周一看几乎是空的）。
  {file:'scripts/statistics-default-tab.mjs',markers:['cmc.statTab','cmc.statRange']},
  // 速度列表按「模型 + 供应商」一行，档位/强度收进行内标签。
  // 聚合在后端 src/speed-groups.mjs，补丁只切换前端数据源。
  {file:'scripts/speed-group-by-model.mjs',markers:['e.modelGroups&&e.modelGroups.length','e.provider??null,e.tier']},
  // 热力图左侧 7 个星期标签（原来只有 4 个，和 7 行格子错位）。
  {file:'scripts/heatmap-weekdays.mjs',markers:['<span>二</span><span>三</span>']},
  // 14 天活跃卡片：每张底部重复印「记录分钟」，14 张共 14 次零信息量。
  // 单位收到标题行说一次，卡片只留日期和数字。
  {file:'scripts/activity-card-labels.mjs',markers:['最近 14 天 · 活跃分钟']},
  // 技能页表格下方的事件流和表格的「最近读取」列信息重复，整段移除。
  {file:'scripts/drop-skill-history.mjs',markers:[],absentAfter:['<h4>最近读取记录</h4>']},
  // 配额页两张折线图的 Y 轴标签右对齐点太靠左，五位数的 Credits 余额
  // 被裁掉首位数字。补丁改的是 console-panels.js，用 verifyFile 校验。
  {file:'scripts/quota-chart-axis.mjs',markers:['x="76" y='],verifyFile:'console-panels.js'},
  // fetch 失败时的英文原文直接弹到中文界面，统一映射成可操作的中文提示。
  {file:'scripts/network-error-copy.mjs',markers:['function lcErrText(']},
  // 统计页成功后不清错误缓存，一次偶发失败会让该筛选组合永远显示
  // 「Failed to fetch」，即使数据已经拉回来了。
  {file:'scripts/clear-stale-analytics-error.mjs',markers:['W9.delete(e),d9.set(e,h9)','e.freshness?.state==="building"']},
  // 统计页柱状图：Y 轴四等分原始最大值得到 609/1,218 这类刻度，
  // 且单日范围会把 1040px 宽度全部给一根柱子。改成整齐步长 + 槽宽上限。
  {file:'scripts/chart-nice-ticks.mjs',markers:[',200)']},
  // Skills 视图的副标题「SKILL.md 读取次数。」被渲染到表格下方，
  // 与表头「读取次数」和卡片「技能读取请求」重复。
  {file:'scripts/drop-skill-subtitle.mjs',markers:['a==="skills"?"":']},
  // 工具视图里 Codex 是「排名→卡片」，其它 harness 是「卡片→排名」，
  // 同页两种顺序；统一成卡片在前。
  {file:'scripts/tools-card-order.mjs',markers:[',m=p+m,p=""}']},
  // 14 天活跃卡片的深浅按全部历史最大值归一，最近两周的值全挤在低档，
  // 364 和 483 同色。改按可见区间归一。
  {file:'scripts/activity-heat-window.mjs',markers:['heatOf=K=>{if(!K.activeMinutes)return 0;']},
  // Token 趋势图 SVG 宽度随采样点增长，等比缩放后图形只占 164px，
  // 上下各留 63px 空白。改 preserveAspectRatio=none 填满容器高度。
  {file:'scripts/trend-svg-fill.mjs',markers:['preserveAspectRatio="none" role="img"']},
  // 总览「每小时用量」只画 0 / 半值 / 最大值三条线，最大值由数据决定，
  // 出现 0 / 1.15 亿 / 2.30 亿。改成整齐步长。
  {file:'scripts/overview-chart-ticks.mjs',markers:['const {st:step,tk:ticks}=cands[0]||{st:Math.max(1,peak),tk:1};']},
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
    // 和写入分支一致：改别的前端文件的补丁按 verifyFile 校验。
    const checked=patch.verifyFile?fs.readFileSync(path.join(dist,patch.verifyFile),'utf8'):text;
    const stale=patch.markers.filter(marker=>!checked.includes(marker));
    if(stale.length)throw Error(`${patch.file} 的补丁未应用，运行 npm run build 重放（缺少 ${stale.join('、')}）`);
    const left=(patch.absentAfter||[]).filter(marker=>checked.includes(marker));
    if(left.length)throw Error(`${patch.file} 的补丁未应用（仍有 ${left.join('、')}），运行 npm run build 重放`);
    continue;
  }
  const result=spawnSync(process.execPath,[path.join(root,patch.file)],{cwd:root,encoding:'utf8'});
  if(result.status!==0)throw Error(`${patch.file} 失败：${(result.stderr||result.stdout||'').trim()}`);
  if(result.stdout.trim())console.log(result.stdout.trim());
  text=fs.readFileSync(path.join(dist,'app.js'),'utf8');
  // 默认校验 app.js；改别的前端文件的补丁用 verifyFile 指定自己的目标。
  const verified=patch.verifyFile?fs.readFileSync(path.join(dist,patch.verifyFile),'utf8'):text;
  const absent=patch.markers.filter(marker=>!verified.includes(marker));
  if(absent.length)throw Error(`${patch.file} 执行后补丁仍缺失：${absent.join('、')}`);
  // 删代码类补丁没有「应出现」的标记，改为断言不该再有的标记。
  const left=(patch.absentAfter||[]).filter(marker=>verified.includes(marker));
  if(left.length)throw Error(`${patch.file} 执行后仍有残留：${left.join('、')}`);
}

// A patch could also reintroduce an old marker; check the final bundle too.
assertLayout(text);

// The page module must be loaded before app.js so the first render of a page
// finds its binder. Every page asset is also served through /manage.
const indexText=fs.readFileSync(path.join(dist,'index.html'),'utf8');
const pageMarkers=['href="/workflow-studio.css"','src="/workflow-studio.js"','href="/remote-mcp.css"','src="/remote-mcp.js"',
  'href="/global-activity.css"','src="/global-activity.js"'];
for(const marker of pageMarkers){
  if(!indexText.includes(marker))throw Error('页面入口未接入：缺少 '+marker+'，运行 npm run build 重放');
}
for(const name of ['workflow-studio.js','workflow-studio.css','remote-mcp.js','remote-mcp.css','global-activity.js','global-activity.css']){
  if(!fs.existsSync(path.join(dist,name)))throw Error('页面前端交付物缺失：'+name);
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
