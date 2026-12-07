import {esc} from './console-management-client.js';

const count=value=>Number(value||0).toLocaleString('zh-CN');
const rate=value=>Number.isFinite(value)?value.toFixed(1)+' Token/s':'—';
// 中转模型在记录里是 `<providerId>::<model>`；展示时和请求记录页一样只留模型名，
// 完整 slug 仍保存在数据里用于过滤。
const modelLabel=value=>String(value||'').replace(/^[^:]{1,80}::/,'');
function renderSpeed(data){
  const totals=data.totals||{},coverage=data.coverage||{};
  return `<div class="token-cards"><article><span>平均输出速度</span><b>${rate(totals.averageTPS)}</b><small>输出 Token ÷ 请求耗时</small></article><article><span>速度 P50</span><b>${rate(totals.p50TPS)}</b><small>${count(totals.samples)} 次有效计量</small></article></div>${totals.samples?`<div class="table-wrap"><table class="token-group-table"><thead><tr><th>模型</th><th>供应商</th><th>请求数</th><th>平均速度</th><th>速度 P50</th></tr></thead><tbody>${(data.groups||[]).map(r=>`<tr><td title="${esc(r.model||'')}">${esc(modelLabel(r.model)||'未记录')}</td><td>${esc(r.provider||'未记录')}</td><td>${count(r.samples)}</td><td>${rate(r.averageTPS)}</td><td>${rate(r.p50TPS)}</td></tr>`).join('')}</tbody></table></div>`:'<div class="empty">当前范围没有同时记录输出 Token 和完整耗时的请求。</div>'}<p class="analytics-note">${count(coverage.failed)} 次失败、${count(coverage.unmeasured)} 次缺少完整计量，未计入速度。</p>`;
}
function renderTools(data,cards){
  const t=data.totals||{},tools=(data.tools||[]).slice(0,50),max=Math.max(1,...tools.map(r=>r.count));
  // 工具调用次数是极端长尾：exec 一家能占 95%+，线性比例会把其余工具压成
  // 一条看不见的线。用平方根压缩比例，小值也保留可见长度；右侧仍显示真实次数。
  const scale=n=>Math.sqrt(Math.max(0,n))/Math.sqrt(max);
  return cards([['调用总数',t.toolCalls],['读取 / 检索',t.reads],['写入 / 编辑',t.writes],['执行调用',t.commands]])+`<div class="tool-rank">${tools.map((r,i)=>`<div><span>${i+1}</span><b title="${esc(r.name)} · ${count(r.count)} 次">${esc(r.name)}</b><progress max="1000" value="${Math.round(scale(r.count)*1000)}"></progress><strong>${count(r.count)}</strong></div>`).join('')||'<div class="empty">当前范围没有已识别的工具调用。</div>'}</div><p class="analytics-note">条形长度按调用次数的平方根缩放，便于看清长尾；右侧为真实次数。</p>`;
}
function renderSkills(data,cards){
  const s=data.skills||{},t=s.totals||{};
  return cards([['技能读取请求',t.reads],['涉及技能',t.skills],['涉及会话',t.sessions]])+`<div class="table-wrap"><table><thead><tr><th>技能</th><th>读取次数</th><th>会话数</th><th>最近读取</th></tr></thead><tbody>${(s.ranking||[]).map(r=>`<tr><td>${esc(r.name)}</td><td>${count(r.reads)}</td><td>${count(r.sessions)}</td><td>${esc(new Date(r.lastRead).toLocaleString('zh-CN'))}</td></tr>`).join('')}</tbody></table></div>${s.ranking?.length?'':'<div class="empty">当前范围没有可识别的 SKILL.md 读取请求。</div>'}`;
}
export function renderHarnessStatistics(data,view,{names,cards,chart,codexBody='',codexCards=''}={}){
  const sections=[];
  if(data?.source!=='harness-only'&&codexBody)sections.push(`<section class="harness-statistics-section"><h4>Codex</h4>${codexBody}${codexCards}</section>`);
  for(const [source,item] of Object.entries(data?.harnesses||{})){
    const c=item.coverage||{};
    if(data?.source!=='harness-only'&&(view==='speed'?!c.requests:!c.available&&!item.totals?.toolCalls))continue;
    const body=view==='speed'?renderSpeed(item):c.available===false&&!(item.totals?.toolCalls)?'<div class="empty">本机没有可读取的工具历史。</div>':view==='tools'?renderTools(item,cards):view==='skills'?renderSkills(item,cards):cards([['读取 / 检索',item.totals?.reads],['写入 / 编辑',item.totals?.writes],['执行调用',item.totals?.commands],['其他',item.totals?.other]])+chart(item.series||[],['reads','writes','commands','other'],['读取 / 检索','写入 / 编辑','执行调用','其他']);
    sections.push(`<section class="harness-statistics-section"><h4>${esc(names[source]||source)}</h4>${body}${c.failedFiles?`<p class="analytics-note" role="alert">${count(c.failedFiles)} 个原生记录未能读取，保留上次已索引数据。</p>`:''}</section>`);
  }
  return sections.join('')||'<div class="empty">当前 harness 没有可读取的统计记录。</div>';
}
