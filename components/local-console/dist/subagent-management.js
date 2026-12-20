import {api,currentHashParts,esc,subscribeRouteMount} from './console-management-client.js';

const names={codex:'Codex',zcode:'ZCode',antigravity:'AGY',claude:'Claude Code',deepseek:'DSH',opencode:'OpenCode',hermes:'Hermes',grok:'Grok',pi:'Pi',commandcode:'CommandCode',acp:'ACP'};
const states={starting:'启动中',running:'运行中',waiting_approval:'等待审批',completed:'已完成',failed:'失败',interrupted:'已停止',unknown:'待确认'};
// 状态的下一步说明：同时写进 title 与 aria-label，让读屏用户拿到的不只是
// 一个颜色或一个词，而是接下来该做什么。
const stateHints={starting:'，等待远程会话启动',running:'，正在执行',waiting_approval:'，需要在子代理会话里批准后才能继续',completed:'，已正常结束，可以归档',failed:'，已异常结束，可查看会话里的错误后归档',interrupted:'，已被停止',unknown:'，尚未拿到明确状态'};
let host,tab='roles',taskState='',catalog=null,roles=null,tasks=null,error='',loading=false,poll,controller,dialog,confirmDialog;
let pendingTabFocus=false,taskRequest=0;
const search={roles:'',tasks:''};
const active=()=>location.hash==='#subagents'&&!document.hidden;
const modelName=model=>model?.displayName||model?.shortName||model?.model||'未指定模型';
const usable=model=>model.available!==false&&model.dispatch?.available!==false;
const levels=model=>(model?.supportedReasoningEfforts||[]).map(row=>row.reasoningEffort);
const route=tail=>'subagent-management/'+tail;
const modelById=id=>catalog?.models?.find(model=>model.model===id);
const label=id=>names[id]||id;
const shortId=id=>String(id||'').slice(0,12);
const count=value=>Number.isFinite(value)?Number(value).toLocaleString('zh-CN'):'—';
const NEEDS=['检索','批量','实现','调试','复核','设计','AGY执行','AGY分析','AGY审查','AGY编排'],NEED_LIMIT=16,NEED_CHARS=32;
const needList=role=>Array.isArray(role?.needs)?role.needs:[];
function parseNeeds(raw){
 const list=[];
 for(const piece of String(raw||'').split(/[,，\r\n]+/)){const item=piece.trim();if(item&&!list.includes(item))list.push(item);}
 return list;
}
function needsProblem(list){
 if(list.length>NEED_LIMIT)return `最多 ${NEED_LIMIT} 个需求标签`;
 const long=list.find(item=>[...item].length>NEED_CHARS);
 return long?`单个标签最长 ${NEED_CHARS} 字：${long}`:'';
}
const POOL_ID='general_pool',POOL_HARNESSES=['pi','zcode'],POOL_SUFFIXES=['/ecnu-max','/deepseek-v4.1-flash','/muse-ember-1.1'];
const isPool=role=>role?.id===POOL_ID;
const poolList=role=>(Array.isArray(role?.pool)?role.pool:[]).filter(id=>entryHarness(id)!=='opencode');
const entryHarness=id=>String(id||'').split('::')[0]||'codex';
const poolCandidate=model=>POOL_HARNESSES.includes(model.harness||entryHarness(model.model))&&POOL_SUFFIXES.some(suffix=>String(model.model).endsWith(suffix))&&levels(model).includes('max');
const entryLabel=id=>{const model=modelById(id);const prefix=label(entryHarness(id))+' · ',name=model?modelName(model):modelId(id);return name.startsWith(prefix)?name:prefix+name;};
function needsField(value){
 return `<div class="sa-field"><label>适用需求<textarea name="needs" rows="2">${esc(needList(value).join('，'))}</textarea></label><div class="sa-need-panel" data-sa-need-panel></div></div>`;
}
function wireNeeds(form,value,showError){
 const area=form.elements.needs,panel=form.querySelector('[data-sa-need-panel]'),own=needList(value),transfers=new Set(),owners=new Map();
 for(const role of roles||[])if(role.id!==value.id)for(const need of needList(role))if(!owners.has(need))owners.set(need,role.name);
 function draw(){
  const list=parseNeeds(area.value);
  const chips=NEEDS.map(need=>{const on=list.includes(need),owner=owners.get(need),moved=on&&owner&&transfers.has(need);return `<button type="button" class="sa-need-chip" data-sa-need="${esc(need)}" aria-pressed="${on}">${esc(need)}${owner?`<span class="sa-need-owner">${moved?`从「${esc(owner)}」移出`:`属于「${esc(owner)}」`}</span>`:''}</button>`;}).join('');
  const pending=list.filter(need=>owners.has(need)&&!transfers.has(need)&&!own.includes(need));
  const problem=needsProblem(list);
  panel.innerHTML=`<div class="sa-need-chips" role="group" aria-label="常用标签">${chips}</div>${pending.length?`<div class="sa-need-moves">${pending.map(need=>`<span>「${esc(need)}」属于「${esc(owners.get(need))}」<button type="button" data-sa-need-transfer="${esc(need)}">转给当前预设</button></span>`).join('')}</div>`:''}${problem?`<p class="sa-need-error" role="alert">${esc(problem)}</p>`:''}`;
 }
 function toggle(need){
  const list=parseNeeds(area.value),on=list.includes(need),owner=owners.get(need);
  area.value=(on?list.filter(item=>item!==need):[...list,need]).join('，');
  if(owner&&!on)transfers.add(need);else if(on)transfers.delete(need);
  showError('');draw();
  [...panel.querySelectorAll('[data-sa-need]')].find(chip=>chip.dataset.saNeed===need)?.focus();
 }
 area.addEventListener('input',()=>{showError('');draw();});
 panel.addEventListener('click',event=>{
  const chip=event.target.closest('[data-sa-need]');if(chip){toggle(chip.dataset.saNeed);return;}
  const move=event.target.closest('[data-sa-need-transfer]');if(!move)return;
  const need=move.dataset.saNeedTransfer;transfers.add(need);showError('');draw();
  [...panel.querySelectorAll('[data-sa-need]')].find(chip=>chip.dataset.saNeed===need)?.focus();
 });
 draw();
 return {
  read(){
   const list=parseNeeds(area.value),problem=needsProblem(list);
   if(problem){showError(problem);return null;}
   const stuck=list.find(need=>owners.has(need)&&!transfers.has(need)&&!own.includes(need));
   if(stuck){showError(`「${stuck}」属于「${owners.get(stuck)}」，先转给当前预设`);return null;}
   return {needs:list,moved:[...transfers].filter(need=>list.includes(need))};
  },
 };
}
function withNeeds(next,roles,target,original,{needs,moved}){
 if(needs.length)next.needs=needs;else delete next.needs;
 const list=(roles||[]).map(role=>{
  if(role.id===target.id)return next;
  const kept=needList(role).filter(need=>!moved.includes(need));
  if(kept.length===needList(role).length)return role;
  const copy={...role};if(kept.length)copy.needs=kept;else delete copy.needs;return copy;
 });
 if(!original)list.push(next);
 return list;
}
async function saveRoles(form,next,showError){
 const buttons=[...form.querySelectorAll('button')];buttons.forEach(button=>button.disabled=true);
 try{const reply=await api(route('roles'),{roles:next});roles=reply.roles;dialog.close();render();}catch(cause){showError(cause.message);}finally{buttons.forEach(button=>button.disabled=false);}
}
function modelId(value){
 const raw=String(value||'');
 try{const parts=JSON.parse(raw.replace(/^[a-z]+::/,''));if(Array.isArray(parts))return parts.join(' / ');}catch{}
 const slug=raw.replace(/^[a-z]+::/,'').split('/').pop()||raw;
 return slug.split('-').map((part)=>part.length<=3?part.toUpperCase():part.charAt(0).toUpperCase()+part.slice(1)).join(' ');
}
function conversation(id){if(!id)return '';const remote=document.querySelector('meta[name="console-gateway"]')?.content==='true',url=new URL(remote?'/console':catalog?.consoleUrl||tasks?.consoleUrl||'/console',location.origin);url.hash='thread='+encodeURIComponent(id);return url.href;}
// 只有一个 tab 停在 Tab 序列里（roving tabindex），方向键在组内移动。
function tabs(){return [['roles','模型配置'],['tasks','任务']].map(([id,name])=>`<button type="button" role="tab" id="sa-tab-${id}" aria-controls="sa-panel-${id}" aria-selected="${tab===id}" tabindex="${tab===id?0:-1}" data-sa-tab="${id}">${name}</button>`).join('');}
function render(){
 if(!host?.isConnected)return;
 const focused=document.activeElement,isSearch=focused?.matches('[data-sa-search]'),isTab=focused?.matches?.('[role=tab]'),selection=isSearch?[focused.selectionStart,focused.selectionEnd]:null;
 host.innerHTML=`<div class="sa-heading"><div><h1>${tab==='tasks'?'子代理任务':'子代理模型'}</h1></div><div class="sa-heading-actions"><button type="button" data-sa-refresh ${loading?'disabled':''}>${loading?'读取中…':'刷新'}</button>${tab==='roles'?`<button type="button" class="primary" data-sa-add ${roles?'':'disabled'}>添加模型配置</button>`:''}</div></div><nav class="sa-tabs" role="tablist" aria-label="子代理管理">${tabs()}</nav><p class="sa-feedback" role="status" ${error?'':'hidden'}>${esc(error)}</p><section class="sa-content" id="sa-panel-${tab}" role="tabpanel" aria-labelledby="sa-tab-${tab}"><div class="sa-toolbar"><input type="search" data-sa-search aria-label="搜索${tab==='tasks'?'任务':'模型配置'}" placeholder="${tab==='tasks'?'搜索任务、模型、项目或会话 ID':'搜索配置、模型、需求、备注'}" value="${esc(search[tab])}">${tab==='tasks'?`<select data-sa-state aria-label="任务状态"><option value="">全部状态</option>${Object.entries(states).map(([key,name])=>`<option value="${key}" ${key===taskState?'selected':''}>${name}</option>`).join('')}</select>`:''}<button type="button" data-sa-clear>清空筛选</button><span data-sa-count role="status"></span></div><div data-sa-body></div></section>`;
 updateList();
 if(isSearch){const input=host.querySelector('[data-sa-search]');input.focus();if(selection)input.setSelectionRange(...selection);}
 else if(pendingTabFocus||isTab){pendingTabFocus=false;host.querySelector('[role=tab][aria-selected=true]')?.focus();}
}
function updateList(){
 const body=host.querySelector('[data-sa-body]');
 const html=tab==='roles'?renderRoles():renderTasks();
 if(body.renderedList!==html){
   const focused=document.activeElement;
   const action=body.contains(focused)?[...body.querySelectorAll('a,button')].find(el=>el===focused):null;
   body.innerHTML=html;
   body.renderedList=html;
   if(action){
     const replacement=[...body.querySelectorAll('a,button')].find(el=>el.outerHTML===action.outerHTML);
     replacement?.focus({preventScroll:true});
   }
 }
 const total=tab==='roles'?roles?.length:tasks?.tasks?.length;
 const hits=body.querySelectorAll('article').length;
 host.querySelector('[data-sa-count]').textContent=total==null?'':(hits===total?'':hits+' / ')+(tab==='tasks'?'最近 '+total+' 个任务':total+' 个配置');
 host.querySelector('[data-sa-clear]').hidden=!search[tab]&&!(tab==='tasks'&&taskState);
}
function renderRoles(){
 if(!roles)return '<div class="sa-empty">正在读取模型配置…</div>';
 const needle=search.roles.trim().toLowerCase();
 const rows=roles.filter(role=>{
  const text=isPool(role)?[role.name,role.notes,needList(role).join(' '),...poolList(role).flatMap(id=>[id,entryLabel(id)])]:[role.name,role.model,role.notes,needList(role).join(' ')];
  return text.some(value=>String(value||'').toLowerCase().includes(needle));
 });
 return rows.length?rows.map(role=>{
  const needs=needList(role),needsHtml=needs.length?`<p class="sa-role-needs">${needs.map(need=>`<span class="sa-need">${esc(need)}</span>`).join('')}</p>`:'',notesHtml=role.notes?`<p class="sa-config-notes">${esc(role.notes)}</p>`:'';
  if(isPool(role)){
   const pool=poolList(role),harnesses=[...new Set(pool.map(entryHarness))];
   const badge=harnesses.length?harnesses.map(label).join(' / '):'0 个模型';
   return `<article class="sa-role sa-pool"><div><h2>${esc(role.name)}<span class="sa-pool-badge">${esc(badge)}</span></h2><p class="sa-role-needs sa-pool-members">${pool.length?pool.map(id=>`<span class="sa-pool-item" title="${esc(id)}">${esc(entryLabel(id))}</span>`).join(''):'<span class="sa-pool-item">未选模型</span>'}</p>${needsHtml}${notesHtml}</div><button type="button" data-sa-edit="${esc(role.id)}">编辑</button></article>`;
  }
  const model=modelById(role.model);
  return `<article class="sa-role"><div><h2>${esc(role.name)}</h2><p>${role.model&&!model?`<span class="sa-harness-label" title="模型目录里已没有这个模型，可能是下线或改名">已下线</span>`:''}${esc(role.model?model?modelName(model):modelId(role.model):'未指定模型')}${role.effort?`<span class="sa-effort">${esc(role.effort)}</span>`:''}</p>${needsHtml}${notesHtml}</div><button type="button" data-sa-edit="${esc(role.id)}">编辑</button></article>`;
 }).join(''):`<div class="sa-empty">${needle?'没有匹配的模型配置':'暂无模型配置'}</div>`;
}
function renderTasks(){
  if(!tasks)return '<div class="sa-empty">正在读取任务…</div>';
  const rows=(tasks.tasks||[]).filter(task=>(!taskState||task.state===taskState)&&[task.name,task.model,task.actualModel,modelName(modelById(task.model)),task.parentId,task.childId,task.projectPath,task.id].some(value=>String(value||'').toLowerCase().includes(search.tasks.trim().toLowerCase())));
  return rows.length?rows.map(task=>{const label=states[task.state]||task.state,desc=label+(stateHints[task.state]||'');return `<article class="sa-task"><div><h2>${esc(task.name||task.actualModel||modelId(task.model))}</h2><p><span class="sa-task-state" data-state="${esc(task.state)}" title="${esc(desc)}" aria-label="状态：${esc(desc)}">${esc(label)}</span><span title="${esc(task.model)}">${esc(modelById(task.model)?modelName(modelById(task.model)):task.actualModel||modelId(task.model))}</span>${Number.isFinite(task.usage?.total)?`<span>${count(task.usage.total)} Token</span>`:''}${task.effort?`<span>${esc(task.effort)}</span>`:''}</p><p class="sa-note">${esc(task.projectPath)}</p><a href="${esc(conversation(task.parentId))}" target="_blank" rel="noopener">父会话 ${esc(shortId(task.parentId))}</a>${task.error?`<p class="sa-feedback">${esc(task.error)}</p>`:''}</div><div class="sa-task-actions">${task.childId?`<a href="${esc(conversation(task.childId))}" target="_blank" rel="noopener">${task.state==='waiting_approval'?'处理审批':'查看会话'}</a>`:''}${['running','waiting_approval'].includes(task.state)?`<button type="button" data-sa-stop="${esc(task.id)}">停止</button>`:['completed','failed','interrupted'].includes(task.state)?`<button type="button" data-sa-archive="${esc(task.id)}">归档</button>`:''}</div></article>`;}).join(''):`<div class="sa-empty">${search.tasks.trim()||taskState?'没有符合筛选条件的任务':'暂无子任务'}</div>`;
}
function schedule(){clearTimeout(poll);if(!active())return;if(catalog?.loading)poll=setTimeout(()=>void load(),2500);else if(tab==='tasks')poll=setTimeout(()=>void loadTasks(),10000);}
async function load(force=false){
  if(loading)return;
  loading=true;error='';render();controller=new AbortController();
  const results=await Promise.allSettled([api(route('models')+(force?'?refresh=1':''),undefined,controller.signal),api(route('roles'),undefined,controller.signal)]);
  if(results[0].status==='fulfilled')catalog=results[0].value;else error=results[0].reason.message;
  if(results[1].status==='fulfilled')roles=results[1].value.roles;else error=[error,results[1].reason.message].filter(Boolean).join('；');
  loading=false;if(host?.isConnected&&active()){render();if(tab==='tasks')void loadTasks();else schedule();}
}
async function loadTasks(){
  if(!active()||tab!=='tasks')return;
  const request=++taskRequest;
  const refresh=host.querySelector('[data-sa-refresh]');
  refresh.disabled=true;
  let message='';
  try{
    const result=await api(route('overview'));
    if(request!==taskRequest||!active()||tab!=='tasks')return;
    tasks=result;
  }catch(cause){message=cause.message;}
  if(request!==taskRequest||!active()||tab!=='tasks')return;
  refresh.disabled=false;
  const feedback=host.querySelector('.sa-feedback');
  feedback.hidden=!message;
  feedback.textContent=message;
  if(tasks)updateList();
  else host.querySelector('[data-sa-body]').textContent='任务读取失败，请刷新重试';
  schedule();
}
// 破坏性操作改用原生 <dialog>：不阻塞主线程，Esc 取消，焦点留在浏览器里。
function ask({title,message,accept,danger=false}){
  return new Promise(resolve=>{
    confirmDialog?.remove();
    const box=document.createElement('dialog');
    box.className='sa-dialog sa-confirm';
    box.setAttribute('aria-labelledby','sa-confirm-title');
    box.innerHTML=`<form method="dialog"><header><h2 id="sa-confirm-title">${esc(title)}</h2></header><div class="sa-form-body"><p>${esc(message)}</p></div><footer><button type="submit" value="cancel" data-sa-confirm-cancel>取消</button><button type="submit" value="ok" class="${danger?'sa-danger':'primary'}">${esc(accept)}</button></footer></form>`;
    const done=ok=>{if(confirmDialog===box)confirmDialog=null;box.remove();resolve(ok);};
    box.addEventListener('close',()=>done(box.returnValue==='ok'),{once:true});
    box.addEventListener('cancel',event=>{event.preventDefault();box.close('cancel');});
    box.addEventListener('click',event=>{if(event.target===box)box.close('cancel');});
    document.body.append(box);box.showModal();
    (box.querySelector('[data-sa-confirm-cancel]')||box.querySelector('button'))?.focus();
  });
}
function editRole(role){
 if(isPool(role))return editPool(role);
 dialog?.close();const original=role||null,value=role||{id:'model_'+crypto.randomUUID().replaceAll('-','').slice(0,12),name:'',model:'',notes:''};
 dialog=document.createElement('dialog');dialog.className='sa-dialog';
 const available=catalog?.models||[],groups=[...new Set(available.map(model=>model.harness||'codex'))];
 dialog.innerHTML=`<form><header><h2>${original?'编辑模型配置':'添加模型配置'}</h2><button type="button" data-sa-close aria-label="关闭">×</button></header><div class="sa-form-body"><label>名称<input name="name" required maxlength="100" value="${esc(value.name)}"></label><label>模型<select name="model" required><option value="">选择模型</option>${value.model&&!available.some(model=>model.model===value.model)?`<option value="${esc(value.model)}" selected>${esc(modelId(value.model))}（未加载）</option>`:''}${groups.map(id=>`<optgroup label="${esc(label(id))}">${available.filter(model=>(model.harness||'codex')===id).map(model=>`<option value="${esc(model.model)}" ${value.model===model.model?'selected':''} ${!usable(model)&&value.model!==model.model?'disabled':''}>${esc(modelName(model))}</option>`).join('')}</optgroup>`).join('')}</select></label><label>思考强度<select name="effort"></select></label>${needsField(value)}<label>备注<textarea name="notes" rows="4" maxlength="32000" placeholder="适合什么任务，供调用它的 Agent 参考">${esc(value.notes||'')}</textarea></label><p class="sa-feedback" data-sa-form-error role="alert" hidden></p></div><footer>${original?'<button type="button" class="sa-delete" data-sa-delete>删除配置</button>':''}<button type="button" data-sa-close>取消</button><button type="submit" class="primary">保存配置</button></footer></form>`;
 const form=dialog.querySelector('form'),modelSelect=form.elements.model,effortSelect=form.elements.effort,formError=form.querySelector('[data-sa-form-error]');
 const showError=message=>{formError.textContent=message;formError.hidden=!message;};
 const needState=wireNeeds(form,value,showError);
 function updateEffort(preserve=false){const model=modelById(modelSelect.value),choices=levels(model),current=preserve?value.effort:'';effortSelect.replaceChildren();for(const level of choices){const option=document.createElement('option');option.value=level;option.textContent=level;effortSelect.append(option);}if(!choices.length){const option=document.createElement('option');option.value=current||'';option.textContent=current||'默认';effortSelect.append(option);}effortSelect.value=choices.includes(current)?current:choices.includes(model?.defaultReasoningEffort)?model.defaultReasoningEffort:choices[0]||current||'';effortSelect.disabled=!choices.length;}
 modelSelect.addEventListener('change',()=>updateEffort());updateEffort(true);
 dialog.addEventListener('click',event=>{if(event.target===dialog||event.target.closest('[data-sa-close]'))dialog.close();});
 form.addEventListener('submit',event=>{
  event.preventDefault();const read=needState.read();if(!read)return;
  const fields=new FormData(form),next={...(original||{}),id:value.id,name:String(fields.get('name')).trim(),model:modelSelect.value,notes:String(fields.get('notes')||'').trim()};
  if(effortSelect.value)next.effort=effortSelect.value;else delete next.effort;
  void saveRoles(form,withNeeds(next,roles,value,original,read),showError);
 });
 form.querySelector('[data-sa-delete]')?.addEventListener('click',async()=>{const ok=await ask({title:'删除模型配置',message:`删除“${value.name}”后，正在调用它的子代理不受影响，但以后不能再选它。此操作不可撤销。`,accept:'删除配置',danger:true});if(ok)void saveRoles(form,roles.filter(role=>role.id!==value.id),showError);});
 dialog.addEventListener('close',()=>dialog.remove(),{once:true});document.body.append(dialog);dialog.showModal();
}
function editPool(role){
 dialog?.close();
 dialog=document.createElement('dialog');dialog.className='sa-dialog';
 const current=poolList(role),candidates=(catalog?.models||[]).filter(poolCandidate);
 const harnesses=POOL_HARNESSES.concat(current.map(entryHarness)).filter((id,index,all)=>all.indexOf(id)===index);
 const groups=harnesses.map(harness=>{
  const options=candidates.filter(model=>(model.harness||entryHarness(model.model))===harness);
  const kept=current.filter(id=>entryHarness(id)===harness&&!options.some(model=>model.model===id));
  const rows=[...options.map(model=>({id:model.model,text:modelName(model),note:''})),...kept.map(id=>({id,text:modelById(id)?modelName(modelById(id)):modelId(id),note:catalog?'不在候选':'目录未加载'}))];
  if(!rows.length)return '';
  return `<div class="sa-pool-group"><span class="sa-pool-legend">${esc(label(harness))}</span><div class="sa-pool-options">${rows.map(row=>`<label class="sa-pool-member" title="${esc(row.id)}"><input type="checkbox" data-sa-pool-member value="${esc(row.id)}" ${current.includes(row.id)?'checked':''}>${esc(row.text)}${row.note?`<span class="sa-need-owner">${esc(row.note)}</span>`:''}</label>`).join('')}</div></div>`;
 }).join('');
 dialog.innerHTML=`<form><header><h2>编辑通用池</h2><button type="button" data-sa-close aria-label="关闭">×</button></header><div class="sa-form-body">${needsField(role)}<div class="sa-field"><span class="sa-field-label">模型</span><div class="sa-pool-groups">${groups||'<span class="sa-need-owner">目录未加载</span>'}</div></div><label>备注<textarea name="notes" rows="4" maxlength="32000">${esc(role.notes||'')}</textarea></label><p class="sa-feedback" data-sa-form-error role="alert" hidden></p></div><footer><button type="button" data-sa-close>取消</button><button type="submit" class="primary">保存配置</button></footer></form>`;
 const form=dialog.querySelector('form'),formError=form.querySelector('[data-sa-form-error]');
 const showError=message=>{formError.textContent=message;formError.hidden=!message;};
 const needState=wireNeeds(form,role,showError);
 form.addEventListener('submit',event=>{
  event.preventDefault();const read=needState.read();if(!read)return;
  const picked=[...form.querySelectorAll('[data-sa-pool-member]')].filter(input=>input.checked).map(input=>input.value);
  if(!picked.length){showError('至少选择一个模型');return;}
  const fields=new FormData(form),next={...role,pool:picked,notes:String(fields.get('notes')||'').trim()};
  void saveRoles(form,withNeeds(next,roles,role,role,read),showError);
 });
 dialog.addEventListener('click',event=>{if(event.target===dialog||event.target.closest('[data-sa-close]'))dialog.close();});
 dialog.addEventListener('close',()=>dialog.remove(),{once:true});document.body.append(dialog);dialog.showModal();
}
async function taskAction(button,action){
  const id=button.dataset[action==='stop'?'saStop':'saArchive'],task=tasks?.tasks.find(task=>task.id===id);if(!task)return;
  if(action==='stop'){const ok=await ask({title:'停止子任务',message:`停止后子代理会立即结束；已经产生的会话内容保留，可稍后查看。`,accept:'停止子任务',danger:true});if(!ok)return;}
  button.disabled=true;try{await api(route('tasks/'+encodeURIComponent(id)+'/'+action),{parentId:task.parentId});await loadTasks();}catch(cause){error=cause.message;render();}finally{button.disabled=false;}
}
// 标签页键盘操作：左右移动、Home/End 跳到首尾，并同步选中项。
function moveTab(event){
  const current=event.target.closest?.('[role=tab]');if(!current)return;
  const list=[...host.querySelectorAll('[role=tab]')],index=list.indexOf(current);if(index<0)return;
  let next;
  if(event.key==='ArrowRight')next=(index+1)%list.length;
  else if(event.key==='ArrowLeft')next=(index-1+list.length)%list.length;
  else if(event.key==='Home')next=0;
  else if(event.key==='End')next=list.length-1;
  else return;
  event.preventDefault();pendingTabFocus=true;list[next].click();
}
function bind(){
  host.addEventListener('input',event=>{if(event.target.matches('[data-sa-search]')){search[tab]=event.target.value;updateList();}});
  host.addEventListener('change',event=>{if(event.target.matches('[data-sa-state]')){taskState=event.target.value;updateList();}});
  host.addEventListener('keydown',event=>{if(event.target.closest?.('[role=tablist]'))moveTab(event);});
  host.addEventListener('click',event=>{const button=event.target.closest('button');if(!button)return;if(button.hasAttribute('data-sa-clear')){
    search[tab]='';
    const input=host.querySelector('[data-sa-search]');
    input.value='';
    if(tab==='tasks'){taskState='';host.querySelector('[data-sa-state]').value='';}
    updateList();input.focus();
  }else if(button.hasAttribute('data-sa-tab')){tab=button.dataset.saTab;error='';render();if(tab==='tasks')void loadTasks();else schedule();}else if(button.hasAttribute('data-sa-refresh'))tab==='tasks'?void loadTasks():void load(true);else if(button.hasAttribute('data-sa-add'))editRole();else if(button.hasAttribute('data-sa-edit'))editRole(roles.find(role=>role.id===button.dataset.saEdit));else if(button.hasAttribute('data-sa-stop'))void taskAction(button,'stop');else if(button.hasAttribute('data-sa-archive'))void taskAction(button,'archive');});
}
function mount(){
  if(currentHashParts().route!=='subagents'){clearTimeout(poll);controller?.abort();dialog?.close();confirmDialog?.close();return;}
  const target=document.querySelector('[data-subagent-management]');if(!target||target===host)return;host=target;bind();render();void load();
}
subscribeRouteMount(mount);
document.addEventListener('visibilitychange',()=>{if(document.hidden){clearTimeout(poll);return;}if(active())void load();});addEventListener('pagehide',()=>{clearTimeout(poll);controller?.abort();});
