// 把 25819 控制台的模型页整改落到 dist/app.js。
//
// 为什么是补丁脚本而不是直接改 dist/app.js：
// dist/ 是 vendor 交付目录，升级会整包替换（见 build.mjs 顶部注释）。
// 这里所有替换都要求锚点存在，锚点消失就报错，避免"补丁悄悄没生效"。
//
// 覆盖的内容：
//   1. 页面标题：模型与供应商组保留可见的 h1（此前被 1×1 隐藏规则吞掉）。
//   2. 模型目录页：筛选条与结果并到同一张面板，状态行压成一行。
//   3. 模型行：只留「设为默认」与「更多」两个操作，其余收进菜单。
//   4. 模型 ID：可读 + 一键复制（复制逻辑对供应商卡片复用）。
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, '..', 'dist');
const target = path.join(dist, 'app.js');

const HELPERS = `// 模型行与供应商卡片共用：次要操作收进菜单，模型 ID 可一键复制。
let lcFocusPending=false;
function lcFocusPage(){const t=B("main h1")||B("main");if(!t)return;if(!t.hasAttribute("tabindex"))t.setAttribute("tabindex","-1");t.focus({preventScroll:true});}
function lcCloseMenus(){document.querySelectorAll(".model-menu.is-open").forEach(m=>{m.classList.remove("is-open");const l=m.querySelector(".model-menu-list");if(l)l.hidden=true;const t=m.querySelector(".model-menu-trigger");if(t)t.setAttribute("aria-expanded","false");});}
function lcMenu(event){const trigger=event.target.closest(".model-menu-trigger");if(trigger){const menu=trigger.closest(".model-menu"),open=!menu.classList.contains("is-open");lcCloseMenus();if(open){menu.classList.add("is-open");const list=menu.querySelector(".model-menu-list");if(list)list.hidden=false;trigger.setAttribute("aria-expanded","true");}return true;}
// 点菜单项时不立刻收起：收起会把触发按钮变成 hidden，焦点随之回到 body，
// 弹窗也就记不住该回到哪里。菜单留到下一次外部点击或页面重绘时再收。
if(event.target.closest(".model-menu-list"))return false;
lcCloseMenus();return false;}
async function lcCopyText(text){try{if(navigator.clipboard&&window.isSecureContext){await navigator.clipboard.writeText(text);return true;}}catch{}try{const area=document.createElement("textarea");area.value=text;area.setAttribute("readonly","");area.style.cssText="position:fixed;top:0;left:0;opacity:0";document.body.append(area);area.select();const ok=document.execCommand("copy");area.remove();return ok;}catch{return false;}}
function lcCopy(event){const button=event.target.closest("[data-copy-value]");if(!button)return false;const value=button.dataset.copyValue||"";if(!value)return false;event.preventDefault();event.stopPropagation();lcCopyText(value).then(ok=>{button.classList.toggle("is-copied",ok);button.setAttribute("title",ok?"已复制":value);L(ok?"已复制模型 ID":"复制失败，请手动选择文本",!ok);setTimeout(()=>button.classList.remove("is-copied"),1600);});return true;}
document.addEventListener("keydown",event=>{if(event.key==="Escape"){const open=document.querySelector(".model-menu.is-open");if(!open)return;const trigger=open.querySelector(".model-menu-trigger");lcCloseMenus();trigger&&trigger.focus({preventScroll:true});}});
// 弹窗「有未保存修改」的判断改用打开瞬间的快照：
// 原实现拿 select 的 selected/defaultSelected 比对，而表单里的下拉是
// 代码填的，selected 与 defaultSelected 永远不等——于是任何带下拉的
// 弹窗都被当成「改过了」，Esc 走不到应用自己的关闭逻辑（无动画、无焦点归位）。
const lcDialogSnapshots=new WeakMap();
function lcSnapshotDialog(dialog){const values=new Map();for(const form of dialog.querySelectorAll("form"))for(const field of form.elements){if(!field.name||field.disabled||field.type==="submit"||field.type==="button")continue;values.set(field,field.type==="checkbox"||field.type==="radio"?String(field.checked):String(field.value));}lcDialogSnapshots.set(dialog,values);}
if(typeof HTMLDialogElement!=="undefined"&&!HTMLDialogElement.prototype.__lcSnapshot){const open=HTMLDialogElement.prototype.showModal;HTMLDialogElement.prototype.showModal=function(){lcSnapshotDialog(this);return open.apply(this,arguments);};HTMLDialogElement.prototype.__lcSnapshot=true;}
`;

const REPLACEMENTS = [
  {
    name: 'menu and copy helpers',
    marker: 'lcDialogSnapshots=new WeakMap',
    from: 'function T9(e,t,a,n=""){',
    to: HELPERS + 'function T9(e,t,a,n=""){',
  },
  {
    name: 'delegated click routes menus and copy first',
    from: 'document.addEventListener("click",async e=>{let t=e.target.closest("[data-filter]");if(t){ie!==t.dataset.filter&&(ie=t.dataset.filter,w0());return}let a=e.target.closest("[data-action]");if(!a)return;',
    to: 'document.addEventListener("click",async e=>{let t=e.target.closest("[data-filter]");if(t){ie!==t.dataset.filter&&(ie=t.dataset.filter,w0());return}if(lcMenu(e)||lcCopy(e))return;let a=e.target.closest("[data-action]");if(!a)return;',
  },
  {
    name: 'model list markup keeps one primary action and a menu',
    from: 'function v0(e){return e.map((t,a)=>`<tr data-model-id="${h(t.id)}"><td data-cell="identity"><div class="model-name"><span class="model-icon ${t.official?"":"relay"}">${t.official?Ne("openai"):"↗"}</span><div><b title="${h(t.name)}">${h(t.name)}</b><small title="${h(t.id)}">${h(t.id)}</small></div></div></td>',
    to: 'function v0(e){return e.map((t,a)=>`<tr data-model-id="${h(t.id)}"><td data-cell="identity"><div class="model-name"><span class="model-icon ${t.official?"":"relay"}">${t.official?Ne("openai"):"↗"}</span><div><b title="${h(t.name)}">${h(t.name)}</b><span class="model-id-line"><code class="model-id" title="${h(t.id)}">${h(t.id)}</code><button type="button" class="model-copy" data-copy-value="${h(t.id)}" aria-label="复制模型 ID ${h(t.name)}" title="复制模型 ID">⧉</button></span></div></div></td>',
  },
  {
    name: 'model row actions collapse into a menu',
    from: '<td data-cell="actions" class="right">${a?`<button class="text" data-action="model-move" data-id="${h(t.id)}" data-before="${h(e[a-1].id)}" title="上移" aria-label="上移 ${h(t.name)}">↑</button>`:""}${a<e.length-1?`<button class="text" data-action="model-move" data-id="${h(t.id)}" data-after="${h(e[a+1].id)}" title="下移" aria-label="下移 ${h(t.name)}">↓</button>`:""}<button class="text" data-action="toggle-model" data-id="${h(t.id)}" data-enabled="${t.enabled===!1}">${t.enabled===!1?"启用":"停用"}</button><button class="text" data-action="model-settings" data-id="${h(t.id)}">设置</button><button class="text" data-action="test" data-id="${h(t.id)}" ${t.enabled===!1||y.config.relayOnly&&t.official?"disabled":""}>测试</button><button class="text" data-action="default" data-id="${h(t.id)}" ${Yt(t)?"":\'disabled title="当前提供商未使用此模型目录"\'}>设为默认</button></td></tr>`).join("")}',
    to: '<td data-cell="actions" class="right"><button class="text model-primary" data-action="default" data-id="${h(t.id)}" ${Yt(t)?"":\'disabled title="当前提供商未使用此模型目录"\'}>设为默认</button><div class="model-menu"><button type="button" class="model-menu-trigger" aria-haspopup="true" aria-expanded="false" aria-label="更多操作：${h(t.name)}" title="更多操作">⋯</button><div class="model-menu-list" hidden>${a?`<button type="button" data-action="model-move" data-id="${h(t.id)}" data-before="${h(e[a-1].id)}">上移</button>`:""}${a<e.length-1?`<button type="button" data-action="model-move" data-id="${h(t.id)}" data-after="${h(e[a+1].id)}">下移</button>`:""}<button type="button" data-action="toggle-model" data-id="${h(t.id)}" data-enabled="${t.enabled===!1}">${t.enabled===!1?"启用":"停用"}</button><button type="button" data-action="model-settings" data-id="${h(t.id)}">设置</button><button type="button" data-action="test" data-id="${h(t.id)}" ${t.enabled===!1||y.config.relayOnly&&t.official?"disabled":""}>测试</button></div></div></td></tr>`).join("")}',
  },
  {
    name: 'model result table accepts a custom empty state',
    from: 'function Wt(e){return`<div class="table-wrap"><table class="model-table" role="table"><thead><tr><th>模型</th><th>来源</th><th>上下文</th><th>默认</th><th class="right">操作</th></tr></thead><tbody>${v0(e)}</tbody></table>${e.length?"":\'<div class="empty">没有匹配的模型</div>\'}</div>`}',
    to: 'function Wt(e,t){return`<div class="table-wrap"><table class="model-table" role="table"><thead><tr><th>模型</th><th>来源</th><th>上下文</th><th>默认</th><th class="right">操作</th></tr></thead><tbody>${v0(e)}</tbody></table>${e.length?"":`<div class="empty">${h(t||"没有匹配的模型")}</div>`}</div>`}',
  },
  {
    name: 'model page keeps filters and results in one panel',
    from: 'return T9("MODELS / 03","模型目录","选择默认模型，或发起一个最小请求检查可用性。",\'<button data-action="refresh-models" \'+(t.running?"disabled":"")+\'>↻ 更新官方模型</button><button data-action="rebuild">重建目录</button>\')+`<div class="notice">${h(a)}</div><div class="toolbar"><div class="segments">${[["all","全部"],["official","官方"],["relay","中转"]].map(([n,s])=>`<button data-filter="${n}" class="${ie===n?"selected":""}" aria-pressed="${ie===n}">${s}</button>`).join("")}</div><input id="search" type="search" placeholder="搜索模型名称或 ID" value="${h(Xe)}" aria-label="搜索模型"><span class="muted" data-model-count aria-live="polite">${e.length} 个模型</span></div><section class="panel" data-model-results>${Wt(e)}</section>`}',
    to: 'return T9("MODELS / 03","模型目录","选择默认模型，或发起一个最小请求检查可用性。",\'<button data-action="refresh-models" \'+(t.running?"disabled":"")+\'>↻ 更新官方模型</button><button data-action="rebuild">重建目录</button>\')+`<section class="panel model-panel" data-model-results><div class="model-toolbar"><div class="segments" role="group" aria-label="模型来源">${[["all","全部"],["official","官方"],["relay","中转"]].map(([n,s])=>`<button data-filter="${n}" class="${ie===n?"selected":""}" aria-pressed="${ie===n}">${s}</button>`).join("")}</div><input id="search" type="search" placeholder="搜索模型名称或 ID" value="${h(Xe)}" aria-label="搜索模型"></div><p class="model-catalog-status${t.error?" is-error":""}" role="status"><span class="model-count" data-model-count aria-live="polite">${e.length} 个模型</span><span class="model-status-text">${h(a)}</span></p>${Wt(e,!y.models?.length&&!t.lastChecked&&!t.error?"正在读取模型目录…":undefined)}</section>`}',
  },
  {
    name: '关闭弹窗后把焦点送回页面主体',
    from: 'e.firstElementChild===t&&e.close(),delete e.dataset.closing}',
    to: 'e.firstElementChild===t&&e.close(),delete e.dataset.closing;lcFocusPending=true,lcCloseMenus();requestAnimationFrame(()=>{const a=document.activeElement;if(!a||a===document.body||!a.getClientRects().length)lcFocusPage();});}',
  },
  {
    name: '页面重绘后补回焦点',
    from: 'f0(e),m1(s,t),Xt(),J9(),R9(),l&&d0(B("#app"),o),l?window.scrollTo(0,i):window.scrollTo(0,0)}',
    to: 'f0(e),m1(s,t),Xt(),J9(),R9(),l&&d0(B("#app"),o),l?window.scrollTo(0,i):window.scrollTo(0,0);lcFocusPending&&((!document.activeElement||document.activeElement===document.body)&&lcFocusPage(),lcFocusPending=false)}',
  },
  {
    name: '窄屏侧栏用短标签，省下一行导航',
    from: 'F0.map(u=>{let[c]=$3[u];return`<a href="#${u==="accounts"?"usage":u}" class="${u===r?"current":""}" ${u===r?\'aria-current="page"\':""}>${Qt(u)}<span>${c}</span></a>`}).join("")}',
    to: 'F0.map(u=>{let[c]=$3[u],s=u==="modelAccounts"?"模型":"";return`<a href="#${u==="accounts"?"usage":u}" class="${u===r?"current":""}" ${u===r?\'aria-current="page"\':""}>${Qt(u)}<span class="nav-label">${c}</span>${s?`<span class="nav-label-short">${s}</span>`:""}</a>`}).join("")}',
  },
  {
    name: '弹窗改动检测改用打开瞬间的快照',
    from: 'function lcDialogDirty(e){const t=e.target;if(t.tagName!=="DIALOG")return!1;for(const f of t.querySelectorAll("form")){for(const field of f.elements){if(!field.name||field.disabled||field.type==="submit"||field.type==="button")continue;if(field.type==="checkbox"||field.type==="radio"){if(field.checked!==field.defaultChecked)return!0}else if(field instanceof HTMLSelectElement){for(const o of field.options)if(o.selected!==o.defaultSelected)return!0}else if(typeof field.value==="string"&&field.defaultValue!==undefined&&field.value!==field.defaultValue)return!0}}return!1}',
    to: 'function lcDialogDirty(e){const t=e.target;if(t.tagName!=="DIALOG")return!1;const snap=lcDialogSnapshots.get(t);for(const f of t.querySelectorAll("form")){for(const field of f.elements){if(!field.name||field.disabled||field.type==="submit"||field.type==="button")continue;if(snap){if(snap.has(field)){const now=field.type==="checkbox"||field.type==="radio"?String(field.checked):String(field.value);if(snap.get(field)!==now)return!0}continue}if(field.type==="checkbox"||field.type==="radio"){if(field.checked!==field.defaultChecked)return!0}else if(field instanceof HTMLSelectElement){for(const o of field.options)if(o.selected!==o.defaultSelected)return!0}else if(typeof field.value==="string"&&field.defaultValue!==undefined&&field.value!==field.defaultValue)return!0}}return!1}',
  },
  {
    name: 'Esc 遇到未保存修改时拦住并说明，而不是默默丢弃',
    from: 'document.addEventListener("cancel",e=>{if(e.target.tagName!=="DIALOG")return;if(lcDialogDirty(e))return;e.preventDefault(),Ie(e.target)},!0)',
    to: 'document.addEventListener("cancel",e=>{if(e.target.tagName!=="DIALOG")return;if(lcDialogDirty(e)){e.preventDefault();const err=e.target.querySelector(".form-error");err&&(err.textContent="有未保存的修改，请先保存或取消");return}e.preventDefault(),Ie(e.target)},!0)',
  },
];

// --- CSS ------------------------------------------------------------------
// dist/*.css 同样是 vendor 交付物：上游整包替换后这些规则会消失。
// 这里把「有归属的规则改写」也做成可重放的补丁：只改写原规则本身，
// 不在文件尾部再堆一层 !important 覆盖。
const CSS_REPLACEMENTS = [
  {
    file: 'console-management-ui.css',
    name: '模型表列宽按「主操作 + 菜单」重排，并清掉失效的 data-model-icon 规则',
    from: `[data-model-results] .model-table{width:100%;table-layout:fixed}[data-model-results] .model-table th,[data-model-results] .model-table td{padding:11px 14px}[data-model-results] .model-table th:first-child{width:29%}[data-model-results] .model-table th:nth-child(2){width:18%}[data-model-results] .model-table th:nth-child(3){width:10%}[data-model-results] .model-table th:nth-child(4){width:12%}[data-model-results] .model-table th:last-child{width:31%;min-width:292px}[data-model-results] .model-table tbody tr:hover{background:color-mix(in srgb,var(--green) 3%,var(--surface,#fff))}[data-model-results] .model-name{min-width:0;max-width:none}[data-model-results] .model-name small{margin-top:3px}[data-model-results] .model-table [data-cell=context]{font-variant-numeric:tabular-nums}[data-model-results] .model-table [data-cell=actions]{white-space:nowrap}`,
    to: `[data-model-results] .model-table{width:100%;table-layout:fixed}[data-model-results] .model-table th,[data-model-results] .model-table td{padding:11px 14px}[data-model-results] .model-table th:first-child{width:36%}[data-model-results] .model-table th:nth-child(2){width:19%}[data-model-results] .model-table th:nth-child(3){width:11%}[data-model-results] .model-table th:nth-child(4){width:13%}[data-model-results] .model-table th:last-child{width:21%;min-width:170px}[data-model-results] .model-table tbody tr:hover{background:color-mix(in srgb,var(--green) 3%,var(--surface,#fff))}[data-model-results] .model-name{min-width:0;max-width:none}[data-model-results] .model-table [data-cell=context]{font-variant-numeric:tabular-nums}[data-model-results] .model-table [data-cell=actions]{white-space:nowrap}`,
  },
  {
    file: 'console-management-ui.css',
    name: '移除失效的 data-model-icon 按钮样式',
    from: `[data-model-results] button[data-model-icon]{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:34px;min-width:34px;height:34px;min-height:34px;margin:0 1px;padding:0;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--muted)}[data-model-results] button[data-model-icon]:hover:not(:disabled){background:color-mix(in srgb,var(--green) 9%,var(--surface,#fff));color:var(--green)}[data-model-results] button[data-model-icon]:focus-visible{outline:2px solid var(--green);outline-offset:1px}[data-model-results] button[data-model-icon]:disabled{opacity:.3}[data-model-results] button[data-model-icon] svg{width:17px;height:17px}[data-model-results] tr:has([data-current=true]) button[data-model-icon=default]{color:var(--green)}[data-model-results] tr:has([data-current=true]) button[data-model-icon=default] svg{fill:color-mix(in srgb,var(--green) 22%,transparent)}
`,
    to: '',
  },
  {
    file: 'console-management-ui.css',
    name: '窄屏下同样移除失效的 data-model-icon 按钮样式',
    from: `[data-model-results] button[data-model-icon]{min-width:40px;min-height:40px;width:40px;height:40px}}`,
    to: `}}`,
  },
  {
    file: 'console-management-ui.css',
    name: '供应商卡片模型行只留布局，字号交给归属段',
    from: `main .src-model{display:grid!important;grid-template-columns:minmax(0,1fr) 88px 34px!important;grid-template-rows:auto!important;align-items:center!important;column-gap:8px!important;row-gap:0!important;height:44px!important;min-height:44px!important;padding:0!important;border:0!important;border-top:1px dashed var(--border)!important;border-radius:0!important;font-size:11.5px!important}`,
    to: `main .src-model{display:grid!important;grid-template-columns:minmax(0,1fr) 92px 34px!important;grid-template-rows:auto!important;align-items:center!important;column-gap:10px!important;row-gap:0!important;padding:0!important;border:0!important;border-top:1px solid var(--border)!important;border-radius:0!important}`,
  },
  {
    file: 'console-management-ui.css',
    name: '供应商卡片：模型名与别名的布局属性',
    from: `main .src-model > .src-model-open > .src-model-name{grid-column:1!important;grid-row:1!important;align-self:end!important;border:0!important;background:none!important;font-weight:400!important;font-size:11.5px!important;line-height:14px!important;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
main .src-model > .src-model-open > .src-model-alias{grid-column:1!important;grid-row:2!important;align-self:start!important;border:0!important;background:none!important;font-size:10px!important;line-height:12px!important;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`,
    to: `main .src-model > .src-model-open > .src-model-name{grid-column:1!important;grid-row:1!important;align-self:end!important;border:0!important;background:none!important;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
main .src-model > .src-model-open > .src-model-alias{grid-column:1!important;grid-row:2!important;align-self:start!important;border:0!important;background:none!important;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`,
  },
  {
    file: 'console-management-ui.css',
    name: '供应商卡片：上下文胶囊与密钥选择器的布局属性',
    from: `main .src-model > .src-model-open > .src-model-ctx{grid-column:2!important;grid-row:1 / span 2!important;align-self:center!important;justify-self:end!important;display:inline-flex!important;align-items:center!important;height:18px!important;padding:0 6px!important;border:1px solid var(--border)!important;border-radius:9px!important;background:#f6f7f3!important;color:#6d7166!important;font-size:10px!important;line-height:16px!important;white-space:nowrap!important;font-variant-numeric:tabular-nums}
main .src-model > .src-key{grid-column:2!important;grid-row:1!important;align-self:center!important;justify-self:end!important;display:flex!important;justify-content:flex-end!important;width:88px!important;height:24px!important;min-height:0!important;margin:0!important;padding:0!important}
main .src-model > .src-key select{width:88px!important;max-width:88px!important;height:24px!important;min-height:24px!important;padding:0 4px!important;border:1px solid var(--border)!important;border-radius:7px!important;background:#fff!important;color:var(--muted)!important;font-size:11px!important}`,
    to: `main .src-model > .src-model-open > .src-model-ctx{grid-column:2!important;grid-row:1 / span 2!important;align-self:center!important;justify-self:end!important;display:inline-flex!important;align-items:center!important;min-height:22px;padding:0 7px!important;border:1px solid var(--border)!important;border-radius:11px!important;background:#f6f7f3!important;white-space:nowrap!important;font-variant-numeric:tabular-nums}
main .src-model > .src-key{grid-column:2!important;grid-row:1!important;align-self:center!important;justify-self:end!important;display:flex!important;justify-content:flex-end!important;width:92px!important;min-height:0!important;margin:0!important;padding:0!important}
main .src-model > .src-key select{width:92px!important;max-width:92px!important;padding:0 6px!important;border:1px solid var(--border)!important;border-radius:7px!important;background:#fff!important;color:#4c534a!important}`,
  },
  {
    file: 'console-management-ui.css',
    name: '供应商卡片的字号归属段抬到可读层级',
    from: `/* 供应商卡片：名称与地址的字号做到可读，不再低于 10.5px */
.harness-codex-providers .src-model-name{font-size: 12px !important;line-height: 15px !important}
.harness-codex-providers .src-model-alias{font-size: 10.5px !important;line-height: 13px !important}
.harness-codex-providers .src-model-ctx{font-size: 10.5px !important}
.harness-codex-providers .src-id strong{font-size: 13px !important}
.harness-codex-providers .src-id small{font-size: 10.5px !important}
.harness-codex-providers .src-state{font-size: 11px !important}
.harness-codex-providers .src-foot > span{font-size: 11px !important}
.harness-codex-providers .src-access{font-size: 11px !important}
.harness-codex-providers .src-key select{font-size: 11.5px !important}
main .src-model > .src-model-open > .src-model-name{font-size: 12px !important;line-height: 15px !important}
main .src-model > .src-model-open > .src-model-alias{font-size: 10.5px !important;line-height: 13px !important}
main .src-model > .src-model-open > .src-model-ctx{font-size: 10.5px !important}

/* 行高随字号微调，保持 44px 总高不挤字 */
main .src-model{height: 46px !important;min-height: 46px !important}
main .src-model > .src-key{height: 26px !important}
main .src-model > .src-key select{height: 26px !important;min-height: 26px !important}`,
    to: `/* 供应商卡片：名称与地址的字号做到可读，不再低于 10.5px
   （这一段是供应商卡片的字号归属处，上面那段只管布局，不再重复写字号） */
.harness-codex-providers .src-model-name{font-size: 14px !important;line-height: 20px !important}
.harness-codex-providers .src-model-alias{font-size: 12px !important;line-height: 16px !important}
.harness-codex-providers .src-model-ctx{font-size: 12px !important;line-height: 18px !important}
.harness-codex-providers .src-id strong{font-size: 15px !important}
.harness-codex-providers .src-id small{font-size: 12.5px !important;line-height: 1.4 !important}
.harness-codex-providers .src-state{font-size: 12px !important}
.harness-codex-providers .src-foot > span{font-size: 12.5px !important}
.harness-codex-providers .src-access{font-size: 13px !important}
.harness-codex-providers .src-key select{font-size: 13px !important}
main .src-model > .src-model-open > .src-model-name{font-size: 14px !important;line-height: 20px !important;font-weight: 500 !important}
main .src-model > .src-model-open > .src-model-alias{font-size: 12px !important;line-height: 16px !important;color: #6b7367 !important}
main .src-model > .src-model-open > .src-model-ctx{font-size: 12px !important;line-height: 18px !important;color: #545b51 !important}

/* 行高随字号微调，保持 48px 总高不挤字 */
main .src-model{height: 48px !important;min-height: 48px !important;font-size: 13px !important}
main .src-model > .src-key{min-height:28px}
main .src-model > .src-key select{min-height:28px}`,
  },
  {
    file: 'console-management-ui.css',
    name: '供应商卡片行内编辑表单字号',
    from: `main .src-model-fields label{display:flex!important;flex-direction:column!important;gap:4px!important;min-width:0!important;margin:0!important;color:#8b8e84!important;font-size:10.5px!important;font-weight:400!important}
main .src-model-fields input,main .src-model-fields select{box-sizing:border-box!important;width:100%!important;min-width:0!important;height:30px!important;min-height:30px!important;padding:0 8px!important;border:1px solid var(--border)!important;border-radius:8px!important;background:#fff!important;color:inherit!important;font-size:11.5px!important}
main .src-model-fields input[readonly]{background:#f6f7f3!important;color:#8b8e84!important}`,
    to: `main .src-model-fields label{display:flex!important;flex-direction:column!important;gap:5px!important;min-width:0!important;margin:0!important;color:var(--muted,#687970)!important;font-size:13px!important;font-weight:400!important}
main .src-model-fields input,main .src-model-fields select{box-sizing:border-box!important;width:100%!important;min-width:0!important;min-height:34px;padding:0 9px!important;border:1px solid var(--border)!important;border-radius:8px!important;background:#fff!important;color:inherit!important;font-size:14px!important}
main .src-model-fields input[readonly]{background:#f6f7f3!important;color:#5f665c!important}
/* 模型 ID：只读但可读可复制，不靠 9px 灰字 */
main .src-model-id{display:flex!important;align-items:flex-end!important;gap:8px!important;min-width:0!important}
main .src-model-id>label{flex:1 1 auto!important;min-width:0!important}
main .src-model-id>button{flex:none!important;min-height:34px;padding:0 12px!important;border-radius:8px!important;font-size:13px!important;white-space:nowrap!important}`,
  },
  {
    file: 'console-management-ui.css',
    name: '供应商卡片头部与底部字号',
    from: `main .src-head .src-id strong{flex:none!important;font-size:12.5px!important}
main .src-head .src-id .src-state{flex:none!important;font-size:10.5px!important;color:#8b8e84!important}
main .src-head .src-id small{flex:1 1 100%!important;min-width:0!important;overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important;color:#9a9d93!important;font-size:10px!important;line-height:1.3!important}`,
    to: `main .src-head .src-id strong{flex:none!important;font-size:15px!important}
main .src-head .src-id .src-state{flex:none!important;font-size:12px!important;color:#5f665c!important}
main .src-head .src-id small{flex:1 1 100%!important;min-width:0!important;overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important;color:#6b7367!important;font-size:12.5px!important;line-height:1.4!important}`,
  },
  {
    file: 'console-management-ui.css',
    name: '供应商卡片底部操作字号',
    from: `main .src-head .src-actions > button,main .src-head .src-actions .relay-menu > button{height:26px!important;min-height:26px!important;padding:0 10px!important;font-size:11.5px!important;line-height:1!important;border-radius:8px!important}
main .src-head .src-actions .relay-menu-trigger{width:26px!important;min-width:26px!important;padding:0!important}`,
    to: `main .src-head .src-actions > button,main .src-head .src-actions .relay-menu > button{min-height:30px;padding:0 12px!important;font-size:13px!important;line-height:1!important;border-radius:8px!important}
main .src-head .src-actions .relay-menu-trigger{width:30px!important;min-width:30px!important;padding:0!important}`,
  },
  {
    file: 'console-management-ui.css',
    name: '供应商卡片折叠区字号',
    from: `main .src-foot > span{flex:1 1 auto!important;min-width:0!important;overflow:hidden!important;color:#8b8e84!important;font-size:10.5px!important;text-overflow:ellipsis!important;white-space:nowrap!important}`,
    to: `main .src-foot > span{flex:1 1 auto!important;min-width:0!important;overflow:hidden!important;color:#6b7367!important;font-size:12.5px!important;text-overflow:ellipsis!important;white-space:nowrap!important}`,
  },
  {
    file: 'console-management-ui.css',
    name: '地址与密钥折叠区字号',
    from: `.src-access{margin-top:10px;border-top:1px solid var(--border);padding-top:8px;font-size:12.5px}`,
    to: `.src-access{margin-top:10px;border-top:1px solid var(--border);padding-top:8px;font-size:13px}`,
  },
  {
    file: 'console-management-ui.css',
    name: '地址与密钥折叠区内容字号',
    from: `.src-access-body h5{margin:0 0 6px;font-size:12.5px;color:var(--muted);font-weight:600}`,
    to: `.src-access-body h5{margin:0 0 6px;font-size:13.5px;color:var(--muted);font-weight:600}`,
  },
  {
    file: 'console-management-ui.css',
    name: '地址与密钥折叠区代码字号',
    from: `.src-access-body code{font-size:12px;background:var(--surface-2,#f4f6f5);padding:2px 6px;border-radius:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:240px}`,
    to: `.src-access-body code{font-size:13px;background:var(--surface-2,#f4f6f5);padding:2px 6px;border-radius:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:240px}`,
  },
  {
    file: 'console-management-ui.css',
    name: '地址与密钥折叠区按钮字号',
    from: `.src-access-body button{font-size:12px;padding:2px 8px;border-radius:6px}`,
    to: `.src-access-body button{font-size:13px;padding:2px 8px;border-radius:6px}`,
  },
  {
    file: 'console-management-ui.css',
    name: '地址与密钥折叠区输入框字号',
    from: `.src-access-body input{font-size:12.5px;padding:5px 8px;border:1px solid var(--border);border-radius:7px;min-width:0;flex:1}`,
    to: `.src-access-body input{font-size:14px;padding:5px 8px;border:1px solid var(--border);border-radius:7px;min-width:0;flex:1}`,
  },
  {
    file: 'app.css',
    name: '窄屏导航换行显示，入口不再藏在横向滚动里',
    from: `.sidebar-nav{flex:none;flex-direction:row;flex-wrap:nowrap;justify-content:flex-start;gap:4px;max-width:100%;overflow-x:auto;overflow-y:hidden;padding:3px;scroll-padding-inline:3px}`,
    to: `.sidebar-nav{flex:none;flex-direction:row;flex-wrap:wrap;justify-content:flex-start;align-content:flex-start;gap:4px;max-width:100%;overflow-x:visible;overflow-y:visible;padding:3px;scroll-padding-inline:3px}`,
  },
  {
    file: 'accounts-tiles.css',
    name: '额度页签条不撑破窄屏，改成条内横向滚动',
    from: `.acct-tabs{display:inline-flex;gap:4px;padding:3px;border-radius:10px;background:#f4f5f2;border:1px solid var(--border)}`,
    to: `overflow-x: auto;`,
  },
  {
    file: 'management.css',
    name: '窄屏导航项收紧，两行放得下全部入口',
    from: `.sidebar-nav{flex-direction:row;padding:2px;gap:4px}.sidebar-nav>a{min-height:38px;font-size:14px;padding:8px 10px}`,
    to: `.sidebar-nav{flex-direction:row;flex-wrap:wrap;align-content:flex-start;padding:2px;gap:4px}.sidebar-nav>a{min-height:38px;font-size:13px;padding:6px 9px;gap:5px}.sidebar-nav>a svg{width:16px;height:16px}.sidebar-nav>a:has(.nav-label-short) .nav-label{display:none}.sidebar-nav>a:has(.nav-label-short) .nav-label-short{display:inline}`,
  },
  {
    file: 'management.css',
    name: '短标签默认隐藏，只在窄屏使用',
    from: `.sidebar-nav>a svg{width:18px;height:18px}`,
    to: `.sidebar-nav>a svg{width:18px;height:18px}.nav-label-short{display:none}`,
  },
];

// 新增的一段规则（模型目录页与页面标题），整段插入，避免散落补丁。
const MODELS_SECTION = `
/* ============================================================
   模型目录页（#models）
   之前：更新状态是一条通栏 notice，筛选条又单独一块，
   两层卡片之间留着大片空白，首个模型卡被推到很下面；
   每行 6 个文字按钮（上移/下移/停用/设置/测试/设为默认）挤在一起。
   现在：状态压成一行，筛选与结果并进同一张面板，
   行内只留「设为默认」与「更多」，其余收进菜单。
   ============================================================ */
.model-panel{margin-bottom:20px;padding:0;overflow:visible}
.model-toolbar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid var(--border)}
.model-toolbar .segments{flex:none}
.model-toolbar input[type=search]{flex:1 1 220px;max-width:360px;min-width:0}
.model-count{flex:none;font-size:14px;color:var(--muted);white-space:nowrap}
.model-catalog-status{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0;padding:8px 16px;border-bottom:1px solid var(--border);background:#f7faf8;color:var(--muted);font-size:13.5px;line-height:1.6}
.model-catalog-status.is-error{background:#fbf0ed;color:#97503f}
.model-catalog-status .model-count{color:inherit;font-weight:600}
.model-panel .table-wrap{max-width:100%;overflow:auto}
.model-panel .empty{padding:28px 16px;text-align:center;font-size:14px}

/* 模型 ID：能读、能复制，不再是 9px 灰字 */
.model-id-line{display:flex;align-items:center;gap:6px;margin-top:4px;min-width:0}
.model-id{display:block;min-width:0;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;line-height:1.5;color:#4a574d;background:#f2f6f3;border:1px solid #e4ebe6;border-radius:6px;padding:1px 6px}
.model-copy{flex:none;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--muted);font-size:14px;line-height:1;cursor:pointer}
.model-copy:hover{background:color-mix(in srgb,var(--green) 10%,var(--surface,#fff));color:var(--green)}
.model-copy.is-copied{color:var(--green);border-color:color-mix(in srgb,var(--green) 35%,transparent)}
.model-copy:focus-visible{outline:2px solid var(--green);outline-offset:1px}

/* 行内次要操作：菜单 */
.model-menu{position:relative;display:inline-flex;vertical-align:middle}
.model-menu-trigger{width:34px;min-width:34px;height:34px;min-height:34px;padding:0;font-size:16px;line-height:1;color:var(--muted);letter-spacing:1px}
.model-menu-trigger:hover:not(:disabled){background:color-mix(in srgb,var(--green) 9%,var(--surface,#fff));color:var(--green)}
.model-menu-list{position:absolute;right:0;top:calc(100% + 4px);z-index:40;display:grid;min-width:132px;padding:5px;border:1px solid var(--border);border-radius:10px;background:var(--surface,#fff);box-shadow:0 10px 28px #14291f22;gap:2px}
.model-menu-list[hidden]{display:none}
.model-menu-list button{display:block;width:100%;min-height:34px;height:auto;padding:0 10px;border:0;border-radius:8px;background:transparent;text-align:left;font-size:14px;box-shadow:none}
.model-menu-list button:hover:not(:disabled){background:color-mix(in srgb,var(--green) 8%,transparent)}
.model-menu-list button:disabled{opacity:.45;cursor:default}
.model-primary{min-height:34px;white-space:nowrap}

main h1[tabindex="-1"]:focus,main[tabindex="-1"]:focus{outline:none}
@media(max-width:760px){.model-toolbar{gap:10px;flex-wrap:nowrap}.model-toolbar .segments{flex:none;flex-wrap:nowrap}.model-toolbar .segments button{padding:6px 10px}.model-toolbar input[type=search]{order:2;flex:1 1 100px;min-width:0;max-width:none}}
`;

function applyTo(file, items, report) {
  const filePath = path.join(dist, file);
  let text = fs.readFileSync(filePath, 'utf8');
  const before = text;
  for (const item of items) {
    const done = item.to ? text.includes(item.to) : !text.includes(item.from);
    if (done) {
      report.skipped.push(`${file}：${item.name}`);
      continue;
    }
    if (!text.includes(item.from)) {
      throw Error(`${file} · ${item.name}：锚点不存在，dist/${file} 可能已换版本。`);
    }
    text = text.replace(item.from, item.to);
    report.applied.push(`${file}：${item.name}`);
  }
  if (text !== before) fs.writeFileSync(filePath, text);
}

let text = fs.readFileSync(target, 'utf8');
const report = {applied: [], skipped: []};
for (const item of REPLACEMENTS) {
  const done = item.marker ? text.includes(item.marker)
    : (item.to ? text.includes(item.to) : !text.includes(item.from));
  if (done) {
    report.skipped.push(`app.js：${item.name}`);
    continue;
  }
  if (!text.includes(item.from)) {
    throw Error(`app.js · ${item.name}：锚点不存在，dist/app.js 可能已换版本。请人工确认后再改补丁。`);
  }
  text = text.replace(item.from, item.to);
  report.applied.push(`app.js：${item.name}`);
}
if (text !== fs.readFileSync(target, 'utf8')) fs.writeFileSync(target, text);

// 新增规则整段插入到 console-management-ui.css（模型页专属段落）。
const cuiPath = path.join(dist, 'console-management-ui.css');
let cui = fs.readFileSync(cuiPath, 'utf8');
if (cui.includes('.model-menu-trigger')) {
  report.skipped.push('console-management-ui.css：模型目录页段落');
} else {
  const anchor = '\n[data-quota-warmup]{padding:12px 16px;margin-bottom:12px}';
  if (!cui.includes(anchor)) throw Error('console-management-ui.css：模型目录页段落插入锚点不存在。');
  cui = cui.replace(anchor, `${MODELS_SECTION}${anchor}`);
  fs.writeFileSync(cuiPath, cui);
  report.applied.push('console-management-ui.css：模型目录页段落');
}

applyTo('console-management-ui.css', CSS_REPLACEMENTS.filter(item => item.file === 'console-management-ui.css'), report);
applyTo('app.css', CSS_REPLACEMENTS.filter(item => item.file === 'app.css'), report);
applyTo('management.css', CSS_REPLACEMENTS.filter(item => item.file === 'management.css'), report);
applyTo('accounts-tiles.css', CSS_REPLACEMENTS.filter(item => item.file === 'accounts-tiles.css'), report);

console.log(JSON.stringify({changed: report.applied.length > 0, applied: report.applied, skipped: report.skipped.length}, null, 1));
