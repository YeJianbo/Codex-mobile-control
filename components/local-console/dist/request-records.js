import { api, currentHashParts, esc as escape, subscribeRouteMount } from './console-management-client.js';

const sources={all:'全部来源',codex:'Codex',router:'网关请求',agy:'Antigravity',claude:'Claude Code',zcode:'ZCode',grok:'Grok',hermes:'Hermes',deepseek:'DeepSeek',opencode:'OpenCode',pi:'Pi',research:'自动科研 Agent'};
const count=value=>value==null?'—':value>=1e8?(value/1e8).toFixed(2)+'亿':value>=1e4?(value/1e4).toFixed(2)+'万':value.toLocaleString('zh-CN');
const seconds=value=>value==null?'—':(value/1000).toFixed(2)+' 秒';
const money=cost=>{
  if(cost?.basis==='subscription_included')return '套餐内';
  if(cost?.credits!=null)return cost.credits.toFixed(2)+' credits';
  if(cost?.usd==null)return '—';
  if(cost.free||cost.usd===0)return '免费';
  return '$'+cost.usd.toFixed(4);
};
const windowLabel=value=>value==='peak'?'峰时':value==='off_peak'?'谷时':'';
const tierLabel=value=>({standard:'标准',default:'标准',fast:'Fast',priority:'Fast',ultrafast:'Ultrafast'})[value]||value||'';
const providerLabel=row=>{
  const known={openai:'OpenAI',anthropic:'Anthropic',google:'Google',deepseek:'DeepSeek',xai:'xAI'};
  const bySource={codex:'OpenAI',agy:'Google',claude:'Anthropic',zcode:'ZCode',grok:'xAI',hermes:'Hermes',deepseek:'DeepSeek',opencode:'OpenCode',router:'网关'};
  if(row.providerName)return row.providerName;
  const raw=String(row.provider||'');
  // Relay providers are identified by an internal handle such as
  // `local_4ff882e7c5cb`; the server resolves those to the configured name.
  if(/^local_[0-9a-f]{8,}$/i.test(raw))return bySource[row.source]||'网关';
  // An unknown id is noise, not information: leave the slot empty.
  return known[raw.toLowerCase()]||(/^[a-z0-9._-]+$/i.test(raw)&&!raw.includes(':')?raw:bySource[row.source]||'');
};
// Relay models are stored as `<providerId>::<model>`. The provider id is an
// internal handle, so the row shows the model alone and keeps the full slug in
// the tooltip; an explicit display name still wins.
const modelLabel=value=>String(value||'').replace(/^[^:]{1,80}::/,'');
const timingLabel=row=>row.timingBasis==='model-output-estimate'?'模型输出片段累计计时，包含推理输出':row.timingBasis==='visible-text-estimate'?'按可见文本片段累计计时；Token 数按 o200k_base 估算':row.timingBasis==='native-recorded'?'来源记录的耗时':row.timingBasis==='request-observed'?'网关从发送到完整响应的耗时':row.timingUnavailableReason||'来源记录未包含耗时';
const timingUnavailable=row=>row.timingUnavailableReason||(row.kind==='aggregate'?`合并了 ${row.requestCount} 次调用，没有单次耗时`:row.durationMs===0?'来源记录的耗时为 0，无法计算速度':row.durationMs==null?row.source==='codex'?'Codex 历史里没有可匹配的输出起止时间':row.source==='router'?'网关记录缺少完整请求耗时':'来源记录未包含请求耗时':null);
const speedUnavailable=row=>row.speedUnavailableReason||(row.outputTokens==null?'记录未包含输出 Token 数':timingUnavailable(row));
const missingSpeedLabel=row=>{if(row.kind==='aggregate')return'多次汇总，无单次速度';const hasTokens=(row.speedTokens??row.outputTokens)!=null,hasDuration=Number.isFinite(row.durationMs)&&row.durationMs>0;if(!hasTokens&&!hasDuration)return'缺输出 Token 和耗时';if(!hasTokens)return'缺输出 Token';if(!hasDuration)return row.source==='codex'?'Codex 历史缺耗时':row.source==='router'?'网关缺耗时':'来源缺耗时';return'无法计算速度';};
let dialog,controller,cursors=[''],data=null,generation=0;
// 已提交的筛选快照。翻页、失败重试和后台追踪都从这份值拼接游标：
// 输入框里还没点「查询」的草稿，不能和上一条件产生的游标一起发给网关。
let committed=null;
const active=()=>dialog?.isConnected&&location.hash==='#requests';
function option(values){return Object.entries(values).map(([id,label])=>`<option value="${id}">${label}</option>`).join('');}
function record(row){
  const time=new Date(row.time).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'});
  const speedLabel=row.timingBasis==='visible-text-estimate'?'可见文本 Token/s':row.timingBasis==='model-output-estimate'?'含推理输出 Token/s':row.timingBasis==='native-recorded'?'本机记录平均 Token/s':'全程 Token/s';
  const hit=row.inputTokens>0&&row.cachedTokens!=null&&row.cachedTokens<=row.inputTokens?(row.cachedTokens/row.inputTokens*100).toFixed(1)+'%':'—';
  const costLabel=({subscription_included:'套餐内',provider_reported:'供应商实报',native:'原生金额',reported:'供应商实报',native_estimate:'按本机计量估价',reference:'按模型参考价估价',official_reference:'按官方参考价估价'})[row.cost?.basis]||(row.cost?.usd!=null||row.cost?.credits!=null?'按参考单价估价':'未计价');
  const costText=row.cost?.free?'费用：供应商标注免费':costLabel;
  const nativeTier=row.tierBasis==='native-setting';
  const provider=providerLabel(row),source=sources[row.source]||row.source;
  const protocolLabel=({response:'response',anthropic:'anthropic',completion:'completion',gemini:'gemini',unknown:''})[row.protocol];
  // Source and provider describe the same thing at two levels, so they share
  // one slot: `Codex · OpenCode`. A gateway row has no harness to name, so it
  // shows the provider alone rather than "网关请求 · OpenCode".
  const identity=source==='网关请求'?(provider||source):[source,provider!==source?provider:''].filter(Boolean).join(' · ');
  // 时间打头：一屏几十行，先看什么时候发生的最有用。协议标签移到模型名那行。
  const metadata=[`<span>${escape(time)}</span>`,identity?`<span class="request-identity">${escape(identity)}</span>`:'',row.purpose==='warmup'?'<span>预热</span>':row.purpose==='test'?'<span>测试</span>':row.purpose==='compact'?'<span>压缩</span>':row.purpose==='branch-summary'?'<span>分支摘要</span>':'',row.kind==='aggregate'?`<span>汇总 ${row.requestCount} 次</span>`:'',row.failed?'<span>请求失败</span>':''].filter(Boolean).join('');
  const tierChip=row.tier?`<span class="tier-chip" title="服务档位">${escape(tierLabel(row.tier))}</span>`:'';
  const value=(label,content)=>`<div><dt>${label}</dt><dd>${escape(content)}</dd></div>`;
  const durationLabel=row.timingBasis==='visible-text-estimate'?'可见文本时长':row.timingBasis==='model-output-estimate'?'模型输出时长（含推理）':'完整耗时';
  return `<details class="request-record"><summary><span class="request-record-model"><span class="request-title"><b title="${escape(row.model||'')}">${escape(modelLabel(row.model)||'—')}</b>${row.effort?`<em class="effort-chip" title="思考强度">${escape(row.effort)}</em>`:''}${tierChip}${row.protocol?`<span class="protocol-chip is-${escape(row.protocol)}" title="接口协议">${escape(protocolLabel||row.protocol)}</span>`:''}</span><small class="request-record-meta">${metadata}</small></span><span>${count(row.totalTokens)}<small>Token</small></span><span title="${escape(speedUnavailable(row)||'')}">${row.averageTPS==null?'—':row.averageTPS.toFixed(1)+`<small class="stat-label">速度</small>`}${row.averageTPS==null?`<small>${missingSpeedLabel(row)}</small>`:""}</span><span>${hit}<small class="stat-label">缓存命中</small></span><span title="${escape(timingUnavailable(row)||'')}">${seconds(row.durationMs===0?null:row.durationMs)+((row.durationMs==null||row.durationMs===0)?'':`<small class="stat-label">耗时</small>`)}${row.durationMs==null||row.durationMs===0?`<small>${row.kind==='aggregate'?'汇总，无单次耗时':row.source==='codex'?'历史无计时':row.source==='router'?'网关缺耗时':'来源缺耗时'}</small>`:""}</span><span>${money(row.cost)}<small class="stat-label">费用</small></span></summary><dl>${row.model?value('模型 ID',row.model):''}${value('输入',count(row.inputTokens))}${value('输出',count(row.outputTokens))}${value('缓存读取',count(row.cachedTokens))}${value('缓存命中率',hit)}${value('缓存写入',count(row.cacheWriteTokens))}${value('推理',count(row.reasoningTokens))}${value('首字',seconds(row.firstTextMs))}${value('首输出',seconds(row.firstOutputMs))}${row.firstByteMs!=null?value('首字节',seconds(row.firstByteMs)):''}${row.afterFirstOutputMs!=null?value('首输出后耗时',seconds(row.afterFirstOutputMs)):''}${row.tier?value(nativeTier?'会话默认服务档位':'响应服务档位',tierLabel(row.tier)):''}${row.requestedTier?value('请求服务档位',tierLabel(row.requestedTier)):''}${row.effort?value('思考强度',row.effort):''}${row.cost?.window?value('计价时段',windowLabel(row.cost.window)+(row.cost.credits!=null?' · credits':'')+(!row.cost.credits&&row.cost.referenceUsd!=null?' · 参考 $'+row.cost.referenceUsd.toFixed(4):'')):''}${row.sessionId?value('会话',row.sessionId):''}${value(speedUnavailable(row)?'速度无法计算':'计时依据',speedUnavailable(row)||timingLabel(row))}${row.errorCode?value('错误',row.errorCode):''}</dl></details>`;
}
function emptyMessage(){
  const selected=dialog.querySelector('[name=source]').value,index=['router','codex','agy'].includes(selected)?selected:'harnesses',missing=(data?.coverage||[]).filter(item=>item.available===false&&(selected==='all'||item.source===index));
  if(missing.length){const names=selected==='all'?missing.map(item=>({router:'网关请求',codex:'Codex',agy:'Antigravity',harnesses:'其他 Harness'}[item.source]||item.source)):[sources[selected]||selected];return `<div class="request-record-empty"><strong>没有符合当前筛选的记录</strong><small>未找到用量索引：${escape(names.join('、'))}</small></div>`;}
  return '<p class="empty">当前筛选范围没有请求记录</p>';
}function render(){
  if(!active())return;
  const body=dialog.querySelector('[data-request-list]'),scroll=body.scrollTop;
  const opened=new Set([...body.querySelectorAll('details[open]')].map(node=>node.dataset.id));
  body.innerHTML=data?.rows?.length?data.rows.map(row=>record(row)).join(''):emptyMessage();
  [...body.querySelectorAll('details')].forEach((node,index)=>{node.dataset.id=data.rows[index].id;node.open=opened.has(node.dataset.id);});
  body.scrollTop=scroll;
  dialog.querySelector('[data-request-page]').textContent=`第 ${cursors.length} 页`;
  dialog.querySelector('[data-requests-prev]').disabled=cursors.length===1;
  dialog.querySelector('[data-requests-next]').disabled=!data?.hasMore;
}
function filterSnapshot(model){
  const form=dialog.querySelector('form');
  const value=name=>String(form.querySelector(`[name=${name}]`)?.value??'');
  // 模型是显式查询：只有提交表单才读取输入框；下拉即时提交时沿用已提交的模型条件。
  return {range:value('range'),source:value('source'),protocol:value('protocol'),purpose:value('purpose'),model:model??value('model').trim()};
}
function requestParams(){
  const params=new URLSearchParams(committed||filterSnapshot(''));
  params.set('cursor',cursors.at(-1));
  return params;
}
async function load({reset=false,commit=false}={}){
  if(!active())return;
  const list=dialog.querySelector('[data-request-list]');
  // 首次进入、点「查询」和下拉即时提交才更新快照；翻页、重试和后台
  // 追踪只读快照，模型输入框里的草稿因此不会混进上一页条件的游标。
  if(commit==='query')committed=filterSnapshot();
  else if(commit)committed=filterSnapshot(committed?.model??'');
  else if(!committed)committed=filterSnapshot('');
  if(reset){cursors=[''];data=null;list.scrollTop=0;}
  if(!data&&!list.children.length)list.innerHTML='<div class="request-record-empty" role="status"><strong>正在读取请求记录…</strong></div>';
  controller?.abort();controller=new AbortController();const ticket=++generation;
  const params=requestParams();
  const tokenTarget=dialog.querySelector('[data-request-status]');tokenTarget.textContent='正在读取';tokenTarget.classList.add('analytics-loading-text');
  const error=dialog.querySelector('[data-request-error]');error.textContent='';
  for(const button of dialog.querySelectorAll('[data-requests-prev],[data-requests-next]'))button.disabled=true;
  try{
    const value=await api('usage/requests?'+params, undefined, controller.signal, 30000);
    if(ticket!==generation||!active())return;data=value;render();
    if(value.refreshing)setTimeout(()=>{if(active()&&ticket===generation)void load();},5000);
  }catch(reason){if(ticket===generation&&active()&&reason.name!=='AbortError'){error.textContent='';error.innerHTML=escape(reason.message)+' <button type="button" data-request-retry>重试</button>';if(!data)list.innerHTML='';}}
  finally{if(ticket===generation){tokenTarget.textContent='';tokenTarget.classList.remove('analytics-loading-text');dialog.querySelector('[data-requests-prev]').disabled=cursors.length===1;dialog.querySelector('[data-requests-next]').disabled=!data?.hasMore;}}
}
function mount(){
  if(currentHashParts().route!=='requests'){generation++;controller?.abort();if(dialog&&!dialog.isConnected)dialog=null;return;}
  const main=document.querySelector('#app main');if(!main||main.querySelector('[data-request-page-root]'))return;
  generation++;controller?.abort();cursors=[''];data=null;committed=null;
  dialog=document.createElement('section');dialog.className='request-records-page';dialog.dataset.requestPageRoot='';
    dialog.innerHTML=`<div class="heading request-records-heading"><div class="page-head-row"><h1>请求记录</h1><span data-request-status role="status"></span></div><nav class="management-tabs" aria-label="统计分类"><a href="#statistics">用量统计</a><a href="#requests" aria-current="page">请求记录</a></nav></div><search aria-label="筛选请求记录"><form class="request-records-filters"><div class="request-filter-group"><label>时间<select name="range">${option({today:'今天',yesterday:'昨天',week:'本周',month:'本月',year:'今年'})}</select></label><label>来源<select name="source">${option(sources)}</select></label><label>协议<select name="protocol">${option({all:'全部协议',response:'response',anthropic:'anthropic',completion:'completion',gemini:'gemini'})}</select></label><label>请求类型<select name="purpose">${option({all:'全部请求',normal:'日常',compact:'压缩','branch-summary':'分支摘要',warmup:'预热',test:'测试'})}</select></label></div><div class="request-filter-group request-filter-query"><label class="request-model-filter">模型<input name="model" type="search" placeholder="搜索模型 ID" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false"></label><button type="submit">查询</button></div></form></search><p data-request-error role="alert"></p><div class="request-list-head" aria-hidden="true"><span>模型</span><span>Token</span><span>速度</span><span>缓存命中</span><span>耗时</span><span>费用</span></div><div data-request-list class="request-records-list"></div><footer><nav aria-label="请求记录分页"><button type="button" data-requests-prev aria-label="上一页请求记录">上一页</button><span data-request-page aria-live="polite"></span><button type="button" data-requests-next aria-label="下一页请求记录">下一页</button></nav></footer>`;
    dialog.querySelector('[name=range]').value='week';
    dialog.querySelector('form').addEventListener('submit',event=>{event.preventDefault();void load({reset:true,commit:'query'});});
    // 下拉筛选沿用即时提交；模型输入只在显式查询（提交）时进入快照。
    dialog.addEventListener('change',event=>{if(event.target.matches('select'))void load({reset:true,commit:'select'});});
    dialog.addEventListener('click',event=>{if(event.target.closest('[data-request-retry]'))void load();});
    dialog.querySelector('[data-requests-prev]').onclick=()=>{cursors.pop();data=null;dialog.querySelector('[data-request-list]').scrollTop=0;void load();};
    dialog.querySelector('[data-requests-next]').onclick=()=>{if(data?.nextCursor){cursors.push(data.nextCursor);data=null;dialog.querySelector('[data-request-list]').scrollTop=0;void load();}};
  main.append(dialog);void load();
}
subscribeRouteMount(mount);
