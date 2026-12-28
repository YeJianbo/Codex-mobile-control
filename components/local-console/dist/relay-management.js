import {api,currentHashParts,esc,subscribeRouteMount} from './console-management-client.js';
import {mountProviderPanel} from './provider-panel.js';

// 供应商列表、模型目录与弹窗已迁到 provider-panel.js。这个模块只保留
// Claude 配置、混合供应商、Codex 额度桥接和 harness 工作区组装。

function mountClaudeProfileTools(form){
  if(form.dataset.claudeTools)return;
  form.dataset.claudeTools='true';
  const box=document.createElement('div');
  box.className='claude-profile-form-actions';
  box.innerHTML='<button type="button" data-model-fetch>获取模型</button><label>测速模型 <select data-speed-field><option value="model">默认模型</option><option value="sonnet">Sonnet 映射</option><option value="opus">Opus 映射</option><option value="haiku">Haiku 映射</option></select></label><button type="button" data-model-speed>测速</button><small class="muted">测速会发送短请求并产生用量</small><span data-model-result role="status" aria-live="polite"></span><datalist id="claude-profile-model-options"></datalist>';
  form.querySelector('[data-claude-profile-key-status]').before(box);
  for(const name of ['model','sonnet','opus','haiku'])form.elements[name].setAttribute('list','claude-profile-model-options');
  mountProfileContextControls(form);
  const list=box.querySelector('datalist'),status=box.querySelector('[data-model-result]'),buttons=box.querySelectorAll('button'),field=box.querySelector('[data-speed-field]');
  let revision=0;
  const clear=()=>{revision++;list.replaceChildren();status.textContent='';};
  form.addEventListener('input',event=>{if(['baseUrl','apiKey','authType','category'].includes(event.target.name))clear();else if(['model','sonnet','opus','haiku'].includes(event.target.name)){revision++;status.textContent='';}});
  form.addEventListener('change',event=>{if(['authType','category'].includes(event.target.name))clear();});
  new MutationObserver(()=>{if(!form.hidden)clear();}).observe(form,{attributes:true,attributeFilter:['hidden']});
  box.addEventListener('click',async event=>{
    const action=event.target.closest('[data-model-fetch],[data-model-speed]');if(!action)return;
    const speed=action.hasAttribute('data-model-speed'),current=++revision;
    const body={app:'claude',id:form.elements.id.value||undefined,baseUrl:form.elements.baseUrl.value,authType:form.elements.authType.value,apiKey:form.elements.apiKey.value,model:form.elements[field.value].value};
    if(form.elements.category.value==='official'){status.textContent='官方登录不使用中转模型列表';return;}
    if(speed&&!body.model.trim()){status.textContent='请先选择或填写测速模型';return;}
    buttons.forEach(button=>button.disabled=true);status.textContent=speed?'正在测速…':'正在获取模型…';
    try{
      const value=await api(speed?'model-accounts/test':'model-accounts/models',body);
      if(current!==revision||!form.isConnected||form.hidden)return;
      if(speed){const rate=value.tokensPerSecond==null?'':` · ${value.tokensPerSecond} token/秒`;status.textContent=`首字 ${value.firstTextMs} ms · 总耗时 ${value.elapsedMs} ms${rate}`;}
      else {list.replaceChildren(...value.models.map(id=>{const option=document.createElement('option');option.value=id;return option;}));status.textContent=`获取到 ${value.models.length} 个模型${value.truncated?'（仅显示前 500 个）':''}，可在模型框中选择`;} 
    }catch(error){if(current===revision&&form.isConnected&&!form.hidden)status.textContent=error.message;}
    finally{buttons.forEach(button=>button.disabled=false);}
  });
}
function mountProfileContextControls(form){
  let context=null,revision=0;
  const controls=[];
  for(const name of ['model','sonnet','opus','haiku']){
    const model=form.elements[name],label=model.closest('label');
    const box=document.createElement('div');box.className='profile-context-control';
    box.innerHTML='<span>自动压缩阈值（Token）</span><div><input type="number" min="100000" max="1000000" step="1000" placeholder="默认" aria-label="自动压缩阈值"><button type="button">保存</button></div><small role="status"></small>';
    const entry=document.createElement('div');entry.className='profile-model-entry';label.before(entry);entry.append(label,box);
    const input=box.querySelector('input'),save=box.querySelector('button'),status=box.querySelector('small');
    const update=()=>{const id=model.value.trim();input.value=Number.isFinite(context?.models?.[id])?String(context.models[id]):'';input.disabled=save.disabled=!context||!id;status.textContent='';};
    model.addEventListener('input',update);
    save.addEventListener('click',async()=>{const id=model.value.trim();if(!id||!input.reportValidity())return;save.disabled=true;status.textContent='保存中…';try{context=await api('claude-context',{model:id,window:input.value?Number(input.value):null});status.textContent=context.envOverride?'已保存；环境变量可能覆盖此设置':'已保存';}catch(error){status.textContent=error.message;}finally{save.disabled=false;}});
    controls.push(update);
  }
  const note=document.createElement('p');note.className='profile-context-note muted';note.textContent='压缩阈值按模型 ID 共用；留空保存可恢复默认。';
  form.querySelector('.claude-profile-fields').after(note);
  new MutationObserver(async()=>{if(form.hidden){revision++;return;}const current=++revision;try{const value=await api('claude-context');if(current!==revision||form.hidden)return;context=value;controls.forEach(fn=>fn());note.textContent='压缩阈值按模型 ID 共用；留空保存可恢复默认。';}catch(error){if(current!==revision||form.hidden)return;context=null;controls.forEach(fn=>fn());note.textContent='无法读取压缩阈值：'+error.message;}}).observe(form,{attributes:true,attributeFilter:['hidden']});
  controls.forEach(fn=>fn());
}
function scanClaudeProfileTools(){const form=document.querySelector('[data-claude-profile-form]');if(form)mountClaudeProfileTools(form);}
subscribeRouteMount(scanClaudeProfileTools);

function enhanceProfileList(section){
  const list=section.querySelector('.claude-profile-list,.harness-profiles');
  if(list)for(const row of list.children){
    const current=(row.firstElementChild?.textContent||'').includes('当前使用')||row.lastElementChild?.textContent.trim()==='当前';
    row.classList.toggle('is-current',current);
  }
  if(!list||list.dataset.profileSearch||list.children.length<5)return;
  list.dataset.profileSearch='true';
  const search=document.createElement('div');search.className='harness-profile-search';
  search.innerHTML='<input type="search" aria-label="搜索供应商" placeholder="搜索供应商"><span role="status" aria-live="polite"></span>';
  list.before(search);
  search.querySelector('input').addEventListener('input',event=>{
    const query=event.target.value.trim().toLocaleLowerCase();let count=0;
    for(const row of list.children){
      const visible=!query||(row.firstElementChild?.textContent||'').toLocaleLowerCase().includes(query);
      row.hidden=!visible;if(visible)count++;
    }
    search.querySelector('[role=status]').textContent=query&&!count?'没有匹配的供应商':'';
  });
}
function enhanceClaudeEditor(section){
  const form=section.querySelector('[data-claude-profile-form]');
  if(!form||form.dataset.dialogEnhanced)return;
  form.dataset.dialogEnhanced='true';
  const dialog=document.createElement('dialog');dialog.className='cm-dialog harness-profile-dialog';
  dialog.innerHTML='<header class="cm-heading"><h2>Claude 服务配置</h2><button type="button" data-claude-profile-action="cancel" aria-label="关闭">✕</button></header><div class="harness-profile-dialog-body"></div>';
  form.before(dialog);dialog.querySelector('.harness-profile-dialog-body').append(form);
  dialog.addEventListener('cancel',event=>{event.preventDefault();dialog.querySelector('[data-claude-profile-action="cancel"]').click();});
  const sync=()=>{
    if(!form.isConnected)return;
    if(!form.hidden&&!dialog.open){dialog.showModal();form.elements.name.focus();}
    else if(form.hidden&&dialog.open)dialog.close();
  };
  new MutationObserver(sync).observe(form,{attributes:true,attributeFilter:['hidden']});
  enhanceProfileList(section);sync();
}

// Keep each harness's existing controls together without rebuilding their forms
// or replacing the event handlers installed by the main console.
let selectedHarness='codex';
let appliedQueryHarness='';
function syncHarnessHash(key){
  const parts=currentHashParts();
  if(parts.route!=='modelAccounts')return;
  const params=new URLSearchParams(parts.params);
  if(params.get('harness')===key)return;
  params.set('harness',key);
  const next='#'+parts.route+'?'+params.toString();
  if(location.hash!==next)history.replaceState(history.state,'',next);
}
function mountDesktopMixedRoute(pane){
  const panel=document.createElement('section');panel.className='panel desktop-mixed-route';
  panel.innerHTML='<div class="panel-head"><div><h3>混合供应商</h3><small class="muted" data-mixed-description>正在读取配置…</small></div><div class="desktop-mixed-actions"><button type="button" data-mixed-edit disabled>编辑</button><button type="button" data-mixed-switch data-action="harness-switch" data-app="claude-desktop" data-id="local:claude-desktop-mixed" disabled>切换</button></div></div><form data-mixed-form hidden><div data-mixed-rows></div><div class="desktop-mixed-actions"><button type="button" data-mixed-cancel>取消</button><button type="submit" class="primary">保存</button></div></form><small data-mixed-status role="status" aria-live="polite"></small>';
  pane.prepend(panel);
  for(const row of pane.querySelectorAll('.harness-profile'))if(row.querySelector('b')?.textContent==='混合供应商')row.remove();
  const description=panel.querySelector('[data-mixed-description]'),edit=panel.querySelector('[data-mixed-edit]'),switchButton=panel.querySelector('[data-mixed-switch]'),form=panel.querySelector('form'),status=panel.querySelector('[data-mixed-status]');
  const roles=['opus','sonnet','haiku'];let mixed=null,desktop=null,providers=[],active=false,loading=false,context=null;
  const providerName=item=>item?item.name+(item.host?`（${item.host}）`:''):'供应商不可用';
  const render=()=>{
    description.textContent=!mixed?'无法读取配置':!mixed.configured?(mixed.legacyHaiku?'当前 Haiku 已使用 ECNU，保存后可切换到完整混合配置':'尚未配置'):roles.map(role=>{const route=mixed.routes[role];if(!route)return `${role[0].toUpperCase()+role.slice(1)}：未配置`;const provider=providers.find(item=>item.app===route.app&&item.id===route.id)||providers.find(item=>item.id===route.id);return `${role[0].toUpperCase()+role.slice(1)}：${providerName(provider)} / ${route.model}`;}).join(' · ');
    edit.disabled=!mixed;switchButton.disabled=!mixed?.configured||active;switchButton.textContent=active?'当前':'切换';form.hidden=true;edit.hidden=false;
  };
  async function refresh(){
    if(loading)return;loading=true;
    try{
      const [data,contextResult]=await Promise.all([api('harnesses'),api('claude-context').then(value=>({value}),error=>({error}))]);desktop=data.desktop||{};context=contextResult.value||null;
      if(!desktop.mixedRoute)throw Error('请更新控制台服务后使用');
      if(desktop.mixedRoute.error)throw Error(desktop.mixedRoute.error);
      mixed=desktop.mixedRoute;
      providers=[{app:'ecnu',id:'ecnu',name:'ECNU（校园）'}];const seen=new Set();
      for(const app of ['claude-desktop','claude'])for(const item of data.apps?.[app]?.profiles||[]){if(item.id==='local:claude-desktop-mixed'||item.category==='official'||seen.has(item.id))continue;seen.add(item.id);providers.push({app,id:item.id,name:item.name});}
      const counts=new Map();for(const item of providers){const name=item.name.trim().toLowerCase();counts.set(name,(counts.get(name)||0)+1);}
      active=desktop.mode==='3p'&&desktop.profileApplied&&desktop.providerId==='local:claude-desktop-mixed';
      render();
      await Promise.all(providers.filter(item=>item.app!=='ecnu'&&(item.name.trim().length<3||counts.get(item.name.trim().toLowerCase())>1)).map(async item=>{try{const profile=await api('harnesses/read',{app:'claude',id:item.id});item.host=new URL(profile.settings?.env?.ANTHROPIC_BASE_URL).hostname;}catch{}}));
      active=desktop.mode==='3p'&&desktop.profileApplied&&desktop.providerId==='local:claude-desktop-mixed';
      status.textContent='';render();
    }catch(error){mixed=null;render();status.textContent=error.message;}
    finally{loading=false;}
  }
  edit.onclick=()=>{
    const rows=panel.querySelector('[data-mixed-rows]');rows.replaceChildren();
    for(const role of roles){
      const legacy=mixed.legacyHaiku&&role==='haiku',current=providers.find(item=>item.id===desktop.providerId),oldRoute=desktop.routes?.find(item=>String(item.name).toLowerCase().includes(role));
      const saved=mixed.routes?.[role]||{app:legacy?'ecnu':current?.app,id:legacy?'ecnu':current?.id,model:legacy?'ecnu-plus':oldRoute?.label||'',label:legacy?'ECNU Plus':oldRoute?.label||role[0].toUpperCase()+role.slice(1)};
      const section=document.createElement('fieldset');section.className='desktop-mixed-row';section.dataset.mixedRole=role;
      const desktopModel=desktop.routes?.find(item=>item.role===role||String(item.name).toLowerCase().includes(role))?.name;
      section.innerHTML=`<legend>${esc(role[0].toUpperCase()+role.slice(1))}</legend><label>供应商<select name="provider" required><option value="">选择供应商</option></select></label><label>实际模型 ID<input name="model" required maxlength="256" placeholder="例如 claude-opus-5-5"></label><label>桌面端显示名称<input name="label" required maxlength="256" placeholder="例如 Opus 5.5"></label><div class="mixed-context"><label>自动压缩阈值（Token）<input type="number" min="100000" max="1000000" step="1000" placeholder="默认" data-mixed-context></label><button type="button" data-mixed-context-save>保存阈值</button><small data-mixed-context-status></small></div>`;
      const select=section.querySelector('select');for(const item of providers){const option=document.createElement('option');option.value=JSON.stringify([item.app,item.id]);option.textContent=providerName(item);select.append(option);}
      const option=providers.find(item=>item.app===saved.app&&item.id===saved.id)||providers.find(item=>item.id===saved.id);if(option)select.value=JSON.stringify([option.app,option.id]);
      section.querySelector('[name=model]').value=saved.model||'';section.querySelector('[name=label]').value=saved.label||'';rows.append(section);
      const input=section.querySelector('[data-mixed-context]'),save=section.querySelector('[data-mixed-context-save]'),message=section.querySelector('[data-mixed-context-status]');
      input.value=Number.isFinite(context?.models?.[desktopModel])?String(context.models[desktopModel]):'';
      input.disabled=save.disabled=!desktopModel||!context;
      message.textContent=desktopModel?`桌面模型 ${desktopModel} · 相同模型 ID 共用`:'无法识别桌面模型';
      save.onclick=async()=>{if(!input.reportValidity())return;save.disabled=true;message.textContent='保存中…';try{context=await api('claude-context',{model:desktopModel,window:input.value?Number(input.value):null});message.textContent=context.envOverride?'已保存；环境变量可能覆盖此设置':'已保存 · 相同模型 ID 共用';}catch(error){message.textContent=error.message;}finally{save.disabled=false;}};
    }
    form.hidden=false;edit.hidden=true;status.textContent='';
  };
  panel.querySelector('[data-mixed-cancel]').onclick=()=>{status.textContent='';render();};
  form.onsubmit=async event=>{
    event.preventDefault();const save=form.querySelector('[type=submit]');save.disabled=true;status.textContent='正在保存…';
    try{const routes={};for(const row of form.querySelectorAll('[data-mixed-role]')){const [app,id]=JSON.parse(row.querySelector('[name=provider]').value);routes[row.dataset.mixedRole]={app,id,model:row.querySelector('[name=model]').value,label:row.querySelector('[name=label]').value};}mixed=await api('harnesses/save',{app:'claude-desktop-mixed-route',routes});render();status.textContent=active?'已保存，新请求使用新路由；显示名称可能需要重新打开 Claude Desktop':'已保存，可切换使用';}
    catch(error){status.textContent=error.message;}
    finally{save.disabled=false;}
  };
  refresh();
  return refresh;
}
function mountCodexClaudeBridge(pane){
  const panel=document.createElement('section');panel.className='panel';
  panel.innerHTML='<div class="panel-head"><h3>Codex 额度</h3></div><div class="desktop-mixed-actions bridge-actions"><button type="button" data-codex-login>登录 Codex</button><button type="button" data-codex-siwc>授权额度</button><button type="button" data-codex-prepare>创建本机供应商</button><a class="bridge-link" href="https://chatgpt.com/settings/usage" target="_blank" rel="noopener noreferrer">查看用量</a></div><p><a data-codex-url target="_blank" rel="noopener noreferrer" hidden>打开 OpenAI 授权页面</a></p><small data-codex-status class="muted" role="status" aria-live="polite"></small>';
  pane.prepend(panel);const status=panel.querySelector('[data-codex-status]'),link=panel.querySelector('[data-codex-url]');let timer;
  async function refresh(){if(!pane.isConnected)return;try{const data=await api('codex-claude-bridge');status.textContent=data.login?.error||(!data.installed?'未安装 CPA 转换组件':data.siwc?'已授权，可在混合供应商中选择 Codex 额度':data.accounts?'已登录，请授权额度':'请先登录 Codex');link.hidden=!data.login?.url;if(data.login?.url)link.href=data.login.url;clearTimeout(timer);if(data.login?.state==='waiting')timer=setTimeout(refresh,1500);}catch(error){status.textContent=error.message==='未找到接口'?'控制台服务更新后可使用。':error.message;}}
  async function login(phase){status.textContent='正在准备登录…';try{const data=await api('codex-claude-bridge/login',{phase});if(data.login?.url){link.href=data.login.url;link.hidden=false;}await refresh();}catch(error){status.textContent=error.message;}}
  panel.querySelector('[data-codex-login]').onclick=()=>void login('codex');panel.querySelector('[data-codex-siwc]').onclick=()=>void login('siwc');
  panel.querySelector('[data-codex-prepare]').onclick=async()=>{status.textContent='正在创建…';try{await api('codex-claude-bridge/prepare',{});status.textContent='已创建，可在混合供应商中选择 Codex 额度（本机）并填写 GPT 模型 ID。';}catch(error){status.textContent=error.message;}};
  return refresh;
}
function mountHarnessWorkspace(){
  if(location.hash.split('?')[0]!=='#modelAccounts')return;
  const queryHarness=currentHashParts().params?.get('harness')?.toLowerCase()||'';
  const main=document.querySelector('#app main');
  if(!main)return;
  const existingWorkspace=main.querySelector('[data-harness-workspace]');
  if(existingWorkspace){
    if(queryHarness&&queryHarness!==appliedQueryHarness){
      const pick=existingWorkspace.querySelector('[data-harness-choice]')||main.querySelector('[data-harness-choice]');
      if(pick&&[...pick.options].some(o=>o.value===queryHarness)){
        appliedQueryHarness=queryHarness;
        if(pick.value!==queryHarness){
          pick.value=queryHarness;
          pick.dispatchEvent(new Event('change',{bubbles:true}));
        }
      }
    }
    return;
  }
  const columns=main.querySelector(':scope > .columns');
  const claude=main.querySelector(':scope > [data-claude-profiles]');
  const opencode=main.querySelector(':scope > [data-opencode-configuration]');
  const switches=[...main.querySelectorAll(':scope > .harness-switch-section')];
  if(!columns&&!claude&&!opencode&&!switches.length)return;

  const groups=new Map();
  const ensure=(key,label)=>{
    if(!groups.has(key))groups.set(key,{key,label,nodes:[]});
    return groups.get(key);
  };
  ensure('codex','Codex');
  if(columns)for(const card of [...columns.querySelectorAll(':scope > .model-account-card')]){
    const title=card.querySelector('h3')?.textContent.trim()||'其他';
    const id=card.querySelector('[data-action="model-account-edit"]')?.dataset.id;
    const key=(id||title).toLowerCase();
    ensure(key,title).nodes.push(card);
  }
  if(claude)ensure('claude','Claude Code').nodes.push(claude);
  if(opencode)ensure('opencode','OpenCode').nodes.push(opencode);
  for(const section of switches){
    const title=section.querySelector('h3')?.textContent.trim()||'其他';
    const app=section.querySelector('[data-action="harness-switch"]')?.dataset.app;
    const key=(app||title).toLowerCase();
    const group=title==='Claude Desktop'?'claude-desktop':key;
    const existing=[...groups.values()].find(item=>item.key===group||item.label.toLowerCase()===title.toLowerCase());
    (existing||ensure(group,title)).nodes.push(section);
  }

  const workspace=document.createElement('section');
  workspace.className='harness-workspace';workspace.dataset.harnessWorkspace='';
  const navigation=document.createElement('nav');navigation.className='harness-workspace-nav';navigation.setAttribute('aria-label','选择 harness');
  const harnessPick=document.createElement('select');harnessPick.dataset.harnessChoice='';
  const harnessPickLabel=document.createElement('label');harnessPickLabel.className='harness-workspace-select';harnessPickLabel.textContent='harness ';harnessPickLabel.append(harnessPick);
  const content=document.createElement('div');content.className='harness-workspace-content';
  const codex=groups.get('codex');
  const codexView=document.createElement('section');codexView.className='harness-codex-providers';
  codexView.innerHTML='<div class="harness-provider-heading"><h3>供应商</h3><div><a href="#providers">连接与路由</a><button type="button" class="primary" data-action="add-provider">添加供应商</button></div></div><div class="pv-host" data-inline-relay></div>';
  codex.nodes.push(codexView);
  const order=['codex','claude','claude-desktop','deepseek','opencode','hermes','gemini','grokbuild','grok','openclaw','pi','mcode'];
  const ordered=[...groups.values()].sort((a,b)=>{
    const index=key=>{const i=order.indexOf(key);return i<0?order.length:i;};
    return index(a.key)-index(b.key);
  });
  if(queryHarness&&queryHarness!==appliedQueryHarness&&groups.has(queryHarness)){selectedHarness=queryHarness;appliedQueryHarness=queryHarness;}
  if(!groups.has(selectedHarness))selectedHarness=ordered[0].key;
  for(const group of ordered){
    if(!group.nodes.length)continue;
    const option=document.createElement('option');option.value=group.key;option.textContent=group.label;harnessPick.append(option);
    const pane=document.createElement('div');pane.className='harness-workspace-pane';pane.dataset.harnessPane=group.key;
    pane.append(...group.nodes);content.append(pane);
  }
  navigation.append(harnessPickLabel);
  let refreshDesktop;
  function select(key){
    selectedHarness=key;
    appliedQueryHarness=key;
    harnessPick.value=key;
    syncHarnessHash(key);
    for(const pane of content.children)pane.hidden=pane.dataset.harnessPane!==key;
    if(key==='claude-desktop')void refreshDesktop?.();
  }
  harnessPick.addEventListener('change',()=>select(harnessPick.value));
  if(groups.has('claude')&&groups.has('claude-desktop')){
    const desktop=groups.get('claude-desktop').nodes[0];
    const head=desktop?.querySelector('.panel-head');
    if(head){const edit=document.createElement('button');edit.type='button';edit.textContent='管理共用供应商';edit.title='前往 Claude Code 管理共用的供应商列表';edit.addEventListener('click',()=>select('claude'));head.append(edit);}
    const desktopPane=content.querySelector('[data-harness-pane="claude-desktop"]');
    const refreshMixed=mountDesktopMixedRoute(desktopPane),refreshCodexBridge=mountCodexClaudeBridge(desktopPane);
    refreshDesktop=()=>{void refreshMixed();void refreshCodexBridge();};
  }
  workspace.append(navigation,content);
  const headActions=main.querySelector(':scope > .heading .actions');
  if(headActions){headActions.prepend(harnessPickLabel);navigation.hidden=true;}
  else navigation.hidden=false;
  const heading=main.querySelector(':scope > .heading');
  if(heading)heading.after(workspace);else main.prepend(workspace);
  if(columns&&!columns.children.length)columns.remove();
  select(selectedHarness);
  mountProviderPanel(codexView.querySelector('[data-inline-relay]'));
  if(claude)enhanceClaudeEditor(claude);
  for(const section of switches)enhanceProfileList(section);
}
subscribeRouteMount(()=>{if(currentHashParts().route==='modelAccounts')mountHarnessWorkspace();});


