import {esc} from './console-management-client.js';
import {serviceIcon} from './service-icons.js';

const count=value=>Number(value||0).toLocaleString('zh-CN');
const rate=value=>Number.isFinite(value)?value.toFixed(1)+' Token/s':'—';
// 中转模型在记录里是 `<providerId>::<model>`；展示时和请求记录页一样只留模型名，
// 完整 slug 仍保存在数据里用于过滤。
const modelLabel=value=>String(value||'').replace(/^[^:]{1,80}::/,'');

// 模型名 → 供应商图标。模型标识没有统一格式（gpt- 属于 OpenAI、gemini- 属于
// Google、ecnu- 是校内模型），按前缀匹配而不是查全表。
const MODEL_ICON=[
  [/^gpt-|^o[13]-|^chatgpt/, 'codex'],
  [/^gemini-|^gemma/, 'gemini'],
  [/^(claude|opus|sonnet|haiku)/, 'claude'],
  [/^deepseek/, 'deepseek'],
  [/^(grok|xai)/, 'grok'],
  [/^(glm|chatglm)/, 'glm'],
  [/^qwen|^tongyi/, 'qwen'],
  [/^(ecnu|hy[0-9])/, 'ecnu'],
  [/^pi[-_]/, 'pi'],
  // 走第三方中转的常见开源模型，按家族归到对应图标
  [/^(flint|muse)/, 'opencode'],
];
function modelIcon(model){
  const name=String(model||'').toLowerCase();
  for(const [re,key] of MODEL_ICON){
    if(!re.test(name))continue;
    const svg=serviceIcon(key);
    if(svg)return `<span class="speed-icon" aria-hidden="true">${svg}</span>`;
  }
  // 没有对应品牌图标的模型用首字母方块，色相按名字哈希，保证同一模型每次一致。
  // 「未记录模型」这类占位名没有首字母可言，用一个小圆点，避免出现？图标。
  const initial=(String(model||'').match(/[a-z0-9]/i)?.[0]||'·').toUpperCase();
  let h=0;
  for(const ch of String(model||''))h=(h*31+ch.charCodeAt(0))>>>0;
  return `<span class="speed-icon is-letter" data-hue="${h%8}" aria-hidden="true">${esc(initial)}</span>`;
}

// 同一模型可能经由多个来源（Codex 直连、OpenCode 中转、AGY 等）产生记录。
// 「全部」视图下按模型合并，速度用总输出 ÷ 总耗时重新加权，
// 而不是把各来源的平均速度再取一次平均（短回复多的来源会失真）。
function mergeSpeedByModel(sources){
  const byModel=new Map();
  for(const {item} of sources){
    for(const row of item.groups||[]){
      const key=row.model||'';
      const label=modelLabel(row.model)||'未记录模型';
      let entry=byModel.get(key);
      if(!entry){
        entry={model:label,providers:new Set(),samples:0,outputTokens:0,durationMs:0,p50:[],harnesses:new Set()};
        byModel.set(key,entry);
      }
      entry.samples+=Number(row.samples)||0;
      entry.outputTokens+=Number(row.outputTokens)||0;
      entry.durationMs+=Number(row.durationMs)||0;
      if(row.provider)entry.providers.add(row.provider);
      if(Number.isFinite(row.p50TPS))entry.p50.push(row.p50TPS);
      if(row.harness||item.harness)entry.harnesses.add(row.harness||item.harness);
    }
  }
  const median=(values)=>{
    if(!values.length)return null;
    const sorted=[...values].sort((a,b)=>a-b);
    return sorted[Math.floor(sorted.length/2)];
  };
  return [...byModel.values()]
    .map(entry=>{
      // provider 是真实供应商名（opencode-go-responses、new-provider-2 等），
      // 不一定是哈希前缀。多个来源时只显示第一个并标数量，避免列宽被拉爆。
      const names=[...entry.providers].filter(Boolean);
      const label=names.length===0?'直连':names.length===1?names[0]:`${names[0]} +${names.length-1}`;
      return {
        model:entry.model,
        label,
        samples:entry.samples,
        averageTPS:entry.durationMs>0?entry.outputTokens/entry.durationMs*1000:null,
        p50TPS:median(entry.p50),
      };
    })
    .filter(row=>row.samples>0)
    .sort((a,b)=>b.samples-a.samples);
}

function renderSpeed(data){
  const totals=data.totals||{},coverage=data.coverage||{};
  return `<div class="token-cards"><article><span>平均输出速度</span><b>${rate(totals.averageTPS)}</b><small>输出 Token ÷ 请求耗时</small></article><article><span>速度 P50</span><b>${rate(totals.p50TPS)}</b><small>${count(totals.samples)} 次有效计量</small></article></div>${totals.samples?`<div class="table-wrap"><table class="token-group-table"><thead><tr><th>模型</th><th>供应商</th><th>请求数</th><th>平均速度</th><th>速度 P50</th></tr></thead><tbody>${(data.groups||[]).map(r=>`<tr><td title="${esc(r.model||'')}">${esc(modelLabel(r.model)||'未记录')}</td><td>${esc(r.provider||'未记录')}</td><td>${count(r.samples)}</td><td>${rate(r.averageTPS)}</td><td>${rate(r.p50TPS)}</td></tr>`).join('')}</tbody></table></div>`:'<div class="empty">当前范围没有同时记录输出 Token 和完整耗时的请求。</div>'}<p class="analytics-note">${count(coverage.failed)} 次失败、${count(coverage.unmeasured)} 次缺少完整计量，未计入速度。</p>`;
}
function renderTools(data,cards){
  const t=data.totals||{},tools=(data.tools||[]).slice(0,50),max=Math.max(1,...tools.map(r=>r.count));
  // 工具调用次数是极端长尾：exec 一家能占 95%+，线性比例会把其余工具压成
  // 一条看不见的线。用平方根压缩比例，小值也保留可见长度；右侧仍显示真实次数。
  // 缩放说明写在页面脚注里，这里不再重复一遍。
  const scale=n=>Math.sqrt(Math.max(0,n))/Math.sqrt(max);
  return cards([['调用总数',t.toolCalls],['读取 / 检索',t.reads],['写入 / 编辑',t.writes],['执行调用',t.commands]])+`<div class="tool-rank">${tools.map((r,i)=>`<div><span>${i+1}</span><b title="${esc(r.name)} · ${count(r.count)} 次">${esc(r.name)}</b><progress max="1000" value="${Math.round(scale(r.count)*1000)}"></progress><strong>${count(r.count)}</strong></div>`).join('')||'<div class="empty">当前范围没有已识别的工具调用。</div>'}</div>`;
}
function renderSkills(data,cards){
  const s=data.skills||{},t=s.totals||{};
  return cards([['技能读取请求',t.reads],['涉及技能',t.skills],['涉及会话',t.sessions]])+`<div class="table-wrap"><table><thead><tr><th>技能</th><th>读取次数</th><th>会话数</th><th>最近读取</th></tr></thead><tbody>${(s.ranking||[]).map(r=>`<tr><td>${esc(r.name)}</td><td>${count(r.reads)}</td><td>${count(r.sessions)}</td><td>${esc(new Date(r.lastRead).toLocaleString('zh-CN'))}</td></tr>`).join('')}</tbody></table></div>${s.ranking?.length?'':'<div class="empty">当前范围没有可识别的 SKILL.md 读取请求。</div>'}`;
}
export function renderHarnessStatistics(data,view,{names,cards,chart,codexBody='',codexCards='',codexSpeed=null}={}){
  const sections=[];
  const sources=Object.entries(data?.harnesses||{})
    .filter(([,item])=>!(data?.source!=='harness-only'&&(view==='speed'?!item.coverage?.requests:!item.coverage?.available&&!item.totals?.toolCalls)))
    .map(([source,item])=>({source,item,harness:source}));

  // 「全部」下的速度视图：不再一个 harness 一段，而是把所有来源的记录
  // 按模型合并成一张排名表。同一个 deepseek-v4.1-flash 无论走 Codex 直连
  // 还是第三方中转，都只占一行，供应商列注明来源。
  //
  // Codex 的原始速度记录不在 data.harnesses 里（它由调用方单独渲染成
  // codexBody），所以要把它的 speed 数据一起并进来，否则「全部」视图会
  // 看不到 GPT 系列。
  if(view==='speed'&&(data?.source==='harness-only'||sources.length>1)){
    const all=[...sources];
    if(codexSpeed?.groups?.length)all.push({source:'codex',item:{groups:codexSpeed.groups},harness:'codex'});
    const rows=mergeSpeedByModel(all);
    if(!rows.length)return '<section class="harness-statistics-section"><h4>全部来源 · 按模型</h4><div class="empty">当前范围没有同时记录输出 Token 和完整耗时的请求。</div></section>';

    // 条形图：长度按平均速度对最慢者的比例，最慢的也留 8% 可见宽度，
    // 否则长尾模型会缩成一条看不见的线。P50 用细条叠在下方做对照——
    // 两者差得远说明速度波动大（长回复和短回复混在一起）。
    // 条形长度用 100 档 CSS 宽度阶梯，不用内联 style：控制台 CSP 是
    // style-src 'self'，内联属性会被浏览器丢弃。取整到 1% 够用了。
    const max=Math.max(...rows.map(r=>r.averageTPS||0),1);
    const bar=(v)=>v==null?0:Math.max(8,Math.round((v/max)*100));
    const chartHtml=`<div class="speed-rank">${rows.map(r=>`<div class="speed-rank-row">
      <span class="speed-rank-label">${modelIcon(r.model)}<b title="${esc(r.model)}">${esc(r.model)}</b></span>
      <span class="speed-rank-bars">
        <i class="is-avg" data-w="${bar(r.averageTPS)}"></i>
        <i class="is-p50" data-w="${bar(r.p50TPS)}"></i>
      </span>
      <strong>${rate(r.averageTPS)}</strong>
      <small>${count(r.samples)} 次</small>
    </div>`).join('')}</div>
    <div class="speed-rank-legend"><span><i class="is-avg"></i>平均速度</span><span><i class="is-p50"></i>P50</span></div>`;

    // 表格不再列供应商：合并后同一模型本来就跨多个来源，
    // 列出来只是「A +1」这种读不出信息的值。请求数保留，它决定样本可信度。
    const tableHtml=`<div class="table-wrap"><table class="token-group-table"><thead><tr><th>模型</th><th>请求数</th><th>平均速度</th><th>速度 P50</th></tr></thead><tbody>${rows.map(r=>`<tr><td class="speed-model-cell">${modelIcon(r.model)}<span title="${esc(r.model)}">${esc(r.model)}</span></td><td>${count(r.samples)}</td><td>${rate(r.averageTPS)}</td><td>${rate(r.p50TPS)}</td></tr>`).join('')}</tbody></table></div>`;

    return `<section class="harness-statistics-section"><h4>全部来源 · 按模型</h4>${chartHtml}${tableHtml}<p class="analytics-note">各来源的计量合并后按总量加权，不是各 harness 平均速度的算术平均。</p></section>`;
  }

  if(data?.source!=='harness-only'&&codexBody)sections.push(`<section class="harness-statistics-section"><h4>Codex</h4>${codexBody}${codexCards}</section>`);
  for(const {source,item} of sources){
    const c=item.coverage||{};
    // 工具/技能视图下，一个 harness 可能「可读但没有任何调用」（Antigravity 当前
    // 就是这种）。这种区块只有四张 0 卡片加一句「没有已识别的调用」，占一整屏
    // 却没有信息，直接不渲染；全都没有时由末尾的空状态兜底。
    if(view==='tools'&&!(item.totals?.toolCalls>0))continue;
    if(view==='skills'&&!(item.skills?.totals?.reads>0))continue;
    const body=view==='speed'?renderSpeed(item):c.available===false&&!(item.totals?.toolCalls)?'<div class="empty">本机没有可读取的工具历史。</div>':view==='tools'?renderTools(item,cards):view==='skills'?renderSkills(item,cards):cards([['读取 / 检索',item.totals?.reads],['写入 / 编辑',item.totals?.writes],['执行调用',item.totals?.commands],['其他',item.totals?.other]])+chart(item.series||[],['reads','writes','commands','other'],['读取 / 检索','写入 / 编辑','执行调用','其他']);
    sections.push(`<section class="harness-statistics-section"><h4>${esc(names[source]||source)}</h4>${body}${c.failedFiles?`<p class="analytics-note" role="alert">${count(c.failedFiles)} 个原生记录未能读取，保留上次已索引数据。</p>`:''}</section>`);
  }
  return sections.join('')||'<div class="empty">当前范围没有可读取的统计记录。</div>';
}
