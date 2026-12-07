import {api,currentHashParts,esc,subscribeRouteMount} from './console-management-client.js';

const names={codex:'Codex',zcode:'ZCode',antigravity:'AGY',claude:'Claude Code',deepseek:'DSH',opencode:'OpenCode',hermes:'Hermes',grok:'Grok',pi:'Pi',commandcode:'CommandCode',acp:'ACP'};
const states={starting:'启动中',running:'运行中',waiting_approval:'等待审批',completed:'已完成',failed:'失败',interrupted:'已停止',unknown:'待确认'};
// 状态的下一步说明：同时写进 title 与 aria-label，让读屏用户拿到的不只是
// 一个颜色或一个词，而是接下来该做什么。
const stateHints={starting:'，等待远程会话启动',running:'，正在执行',waiting_approval:'，需要在子代理会话里批准后才能继续',completed:'，已正常结束，可以归档',failed:'，已异常结束，可查看会话里的错误后归档',interrupted:'，已被停止',unknown:'，尚未拿到明确状态'};
let host,tab='roles',search='',catalog=null,roles=null,tasks=null,error='',loading=false,poll,controller,dialog,confirmDialog;
let pendingTabFocus=false;
const active=()=>location.hash==='#subagents'&&!document.hidden;
const modelName=model=>model?.displayName||model?.shortName||model?.model||'未指定模型';
const usable=model=>model.available!==false&&model.dispatch?.available!==false;
const levels=model=>(model?.supportedReasoningEfforts||[]).map(row=>row.reasoningEffort);
const route=tail=>'subagent-management/'+tail;
const modelById=id=>catalog?.models?.find(model=>model.model===id);
const label=id=>names[id]||id;
const shortId=id=>String(id||'').slice(0,12);
const count=value=>Number.isFinite(value)?Number(value).toLocaleString('zh-CN'):'—';
function modelId(value){try{const parts=JSON.parse(String(value).replace(/^[a-z]+::/,''));if(Array.isArray(parts))return parts.join(' / ');}catch{}return String(value||'');}
function conversation(id){if(!id)return '';const remote=document.querySelector('meta[name="console-gateway"]')?.content==='true',url=new URL(remote?'/console':catalog?.consoleUrl||tasks?.consoleUrl||'/console',location.origin);url.hash='thread='+encodeURIComponent(id);return url.href;}
// 只有一个 tab 停在 Tab 序列里（roving tabindex），方向键在组内移动。
function tabs(){return [['roles','模型配置'],['tasks','任务']].map(([id,name])=>`<button type="button" role="tab" id="sa-tab-${id}" aria-controls="sa-panel-${id}" aria-selected="${tab===id}" tabindex="${tab===id?0:-1}" data-sa-tab="${id}">${name}</button>`).join('');}
function render(){
 if(!host?.isConnected)return;
 const focused=document.activeElement,isSearch=focused?.matches('[data-sa-search]'),isTab=focused?.matches?.('[role=tab]'),selection=isSearch?[focused.selectionStart,focused.selectionEnd]:null;
 host.innerHTML=`<div class="sa-heading"><div><h1>子代理模型</h1><p>${roles?.length||0} 个配置</p></div><div class="sa-heading-actions"><button type="button" data-sa-refresh ${loading?'disabled':''}>${loading?'读取中…':'刷新'}</button><button type="button" class="primary" data-sa-add ${roles?'':'disabled'}>添加模型配置</button></div></div><nav class="sa-tabs" role="tablist" aria-label="子代理管理">${tabs()}</nav><p class="sa-feedback" role="status" ${error?'':'hidden'}>${esc(error)}</p><section class="sa-content" id="sa-panel-${tab}" role="tabpanel" aria-labelledby="sa-tab-${tab}"><div class="sa-toolbar"><input type="search" data-sa-search aria-label="搜索模型配置" placeholder="搜索配置、模型、备注" value="${esc(search)}"><span>${tab==='tasks'?'最近 50 个任务':''}</span></div><div data-sa-body>${tab==='roles'?renderRoles():renderTasks()}</div></section>`;
 if(isSearch){const input=host.querySelector('[data-sa-search]');input.focus();if(selection)input.setSelectionRange(...selection);}
 else if(pendingTabFocus||isTab){pendingTabFocus=false;host.querySelector('[role=tab][aria-selected=true]')?.focus();}
}
function renderRoles(){
 if(!roles)return '<div class="sa-empty">正在读取模型配置…</div>';
 const rows=roles.filter(role=>[role.name,role.model,role.notes].some(value=>String(value||'').toLowerCase().includes(search.toLowerCase())));
 return rows.length?rows.map(role=>{const model=modelById(role.model);return `<article class="sa-role"><div><h2>${esc(role.name)}</h2><p>${model?.harness?`<span class="sa-harness-label">${esc(label(model.harness))}</span>`:''}${esc(role.model?model?modelName(model):modelId(role.model):'未指定模型')}${role.effort?`<span class="sa-effort">${esc(role.effort)}</span>`:''}</p>${role.notes?`<p class="sa-config-notes">${esc(role.notes)}</p>`:''}</div><button type="button" data-sa-edit="${esc(role.id)}">编辑</button></article>`;}).join(''):'<div class="sa-empty">暂无模型配置</div>';
}
function renderTasks(){
  if(!tasks)return '<div class="sa-empty">正在读取任务…</div>';
  const rows=(tasks.tasks||[]).filter(task=>[task.model,task.parentId,task.projectPath].some(value=>String(value||'').toLowerCase().includes(search.toLowerCase())));
  return rows.length?rows.map(task=>{const label=states[task.state]||task.state,desc=label+(stateHints[task.state]||'');return `<article class="sa-task"><div><h2>${esc(modelName(modelById(task.model))==='未指定模型'?modelId(task.model):modelName(modelById(task.model)))}</h2><p><span class="sa-task-state" data-state="${esc(task.state)}" title="${esc(desc)}" aria-label="状态：${esc(desc)}">${esc(label)}</span><span>${count(task.usage?.total)} Token</span>${task.effort?`<span>${esc(task.effort)}</span>`:''}</p><p class="sa-note">${esc(task.projectPath)}</p><a href="${esc(conversation(task.parentId))}" target="_blank" rel="noopener">父会话 ${esc(shortId(task.parentId))}</a>${task.error?`<p class="sa-feedback">${esc(task.error)}</p>`:''}</div><div class="sa-task-actions">${task.childId?`<a href="${esc(conversation(task.childId))}" target="_blank" rel="noopener">${task.state==='waiting_approval'?'处理审批':'查看会话'}</a>`:''}${['running','waiting_approval'].includes(task.state)?`<button type="button" data-sa-stop="${esc(task.id)}">停止</button>`:['completed','failed','interrupted'].includes(task.state)?`<button type="button" data-sa-archive="${esc(task.id)}">归档</button>`:''}</div></article>`;}).join(''):'<div class="sa-empty">暂无子任务</div>';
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
  try{tasks=await api(route('overview'));error='';}catch(cause){error=cause.message;}
  if(active()){render();schedule();}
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
 dialog?.close();const original=role||null,value=role||{id:'model_'+crypto.randomUUID().replaceAll('-','').slice(0,12),name:'',model:'',notes:''};
 dialog=document.createElement('dialog');dialog.className='sa-dialog';
 const available=catalog?.models||[],groups=[...new Set(available.map(model=>model.harness||'codex'))];
 dialog.innerHTML=`<form><header><h2>${original?'编辑模型配置':'添加模型配置'}</h2><button type="button" data-sa-close aria-label="关闭">×</button></header><div class="sa-form-body"><label>名称<input name="name" required maxlength="100" value="${esc(value.name)}"></label><label>模型<select name="model" required><option value="">选择模型</option>${value.model&&!available.some(model=>model.model===value.model)?`<option value="${esc(value.model)}" selected>${esc(modelId(value.model))}（未加载）</option>`:''}${groups.map(id=>`<optgroup label="${esc(label(id))}">${available.filter(model=>(model.harness||'codex')===id).map(model=>`<option value="${esc(model.model)}" ${value.model===model.model?'selected':''} ${!usable(model)&&value.model!==model.model?'disabled':''}>${esc(modelName(model))}</option>`).join('')}</optgroup>`).join('')}</select></label><label>思考强度<select name="effort"></select></label><label>备注<textarea name="notes" rows="4" maxlength="32000" placeholder="适合什么任务，供调用它的 Agent 参考">${esc(value.notes||'')}</textarea></label><p class="sa-feedback" data-sa-form-error role="alert" hidden></p></div><footer>${original?'<button type="button" class="sa-delete" data-sa-delete>删除配置</button>':''}<button type="button" data-sa-close>取消</button><button type="submit" class="primary">保存配置</button></footer></form>`;
 const form=dialog.querySelector('form'),modelSelect=form.elements.model,effortSelect=form.elements.effort;
 function updateEffort(preserve=false){const model=modelById(modelSelect.value),choices=levels(model),current=preserve?value.effort:'';effortSelect.replaceChildren();for(const level of choices){const option=document.createElement('option');option.value=level;option.textContent=level;effortSelect.append(option);}if(!choices.length){const option=document.createElement('option');option.value=current||'';option.textContent=current||'默认';effortSelect.append(option);}effortSelect.value=choices.includes(current)?current:choices.includes(model?.defaultReasoningEffort)?model.defaultReasoningEffort:choices[0]||current||'';effortSelect.disabled=!choices.length;}
 modelSelect.addEventListener('change',()=>updateEffort());updateEffort(true);
 dialog.addEventListener('click',event=>{if(event.target===dialog||event.target.closest('[data-sa-close]'))dialog.close();});
 async function save(next){const buttons=[...form.querySelectorAll('button')];buttons.forEach(button=>button.disabled=true);try{const reply=await api(route('roles'),{roles:next});roles=reply.roles;dialog.close();render();}catch(cause){const feedback=form.querySelector('[data-sa-form-error]');feedback.textContent=cause.message;feedback.hidden=false;}finally{buttons.forEach(button=>button.disabled=false);}}
 form.addEventListener('submit',event=>{event.preventDefault();const fields=new FormData(form),next={id:value.id,name:String(fields.get('name')).trim(),model:modelSelect.value,notes:String(fields.get('notes')||'').trim()};if(effortSelect.value)next.effort=effortSelect.value;void save(original?roles.map(role=>role.id===original.id?next:role):[...roles,next]);});
 form.querySelector('[data-sa-delete]')?.addEventListener('click',async()=>{const ok=await ask({title:'删除模型配置',message:`删除“${value.name}”后，正在调用它的子代理不受影响，但以后不能再选它。此操作不可撤销。`,accept:'删除配置',danger:true});if(ok)void save(roles.filter(role=>role.id!==value.id));});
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
  host.addEventListener('input',event=>{if(event.target.matches('[data-sa-search]')){search=event.target.value;render();}});
  host.addEventListener('keydown',event=>{if(event.target.closest?.('[role=tablist]'))moveTab(event);});
  host.addEventListener('click',event=>{const button=event.target.closest('button');if(!button)return;if(button.hasAttribute('data-sa-tab')){tab=button.dataset.saTab;error='';render();if(tab==='tasks')void loadTasks();else schedule();}else if(button.hasAttribute('data-sa-refresh'))void load(true);else if(button.hasAttribute('data-sa-add'))editRole();else if(button.hasAttribute('data-sa-edit'))editRole(roles.find(role=>role.id===button.dataset.saEdit));else if(button.hasAttribute('data-sa-stop'))void taskAction(button,'stop');else if(button.hasAttribute('data-sa-archive'))void taskAction(button,'archive');});
}
function mount(){
  if(currentHashParts().route!=='subagents'){clearTimeout(poll);controller?.abort();dialog?.close();confirmDialog?.close();return;}
  const target=document.querySelector('[data-subagent-management]');if(!target||target===host)return;host=target;bind();render();void load();
}
subscribeRouteMount(mount);
document.addEventListener('visibilitychange',()=>{if(document.hidden){clearTimeout(poll);return;}if(active())void load();});addEventListener('pagehide',()=>{clearTimeout(poll);controller?.abort();});
