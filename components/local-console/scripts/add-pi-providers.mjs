// Add the Pi provider/model editor to the shipped console bundle.
//
// The console's dist/ is a released bundle with no separate frontend project
// (see build.mjs), so features are added by patching it.
//
// The form follows @deepseek-ai/dsh-client-ui-settings-models — the DSH settings
// UI shipped with this machine's DeepSeek harness:
//   - the route id, display name, endpoint, protocol and key are a vertical
//     field list, each a label above a full-width control;
//   - capacities are typed as 256K / 1M and stored as plain token counts;
//   - a model row shows id and name; context window, output limit and input
//     types sit behind a disclosure so the common case stays two fields wide;
//   - adding a provider is its own form (the id is being chosen), editing one
//     keeps the id fixed;
//   - the API key is write-only: a blank field keeps the stored credential.
//
// Idempotent: a marker that is already present is skipped.

import fs from 'node:fs';

const file = new URL('../dist/app.js', import.meta.url);
let text = fs.readFileSync(file, 'utf8');
const skipped = [];

function apply(label, before, after) {
  if (text.includes(after)) { skipped.push(`${label}: 已应用`); return; }
  if (!text.includes(before)) { skipped.push(`${label}: 锚点已随上游变更`); return; }
  text = text.replace(before, after);
}

const BT = String.fromCharCode(96);   // backtick, so this script stays plain
const Q = String.fromCharCode(39);    // single quote

const PANEL = `
var piCache={providers:[]};
function piEsc(value){return String(value==null?'':value).replace(/[&<>"']/g,function(char){return({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[char];});}

// Capacities are written the way model cards quote them (256K, 1M) and stored as
// plain token counts, matching the DSH models editor so the same input works the
// same way in both places.
var PI_CAPACITY=/^(\\d+(?:\\.\\d+)?)([km])?$/i;
function piParseCapacity(text){
  var trimmed=String(text==null?'':text).trim();
  if(!trimmed)return undefined;
  var match=PI_CAPACITY.exec(trimmed);
  if(!match)return NaN;
  var scale=match[2]?({k:1000,m:1000000})[match[2].toLowerCase()]:1;
  return Math.round(Number(match[1])*scale);
}
function piFormatCapacity(value){
  if(!Number.isInteger(value)||value<=0)return String(value==null?'':value);
  if(value%1000000===0)return (value/1000000)+'M';
  if(value%1000===0)return (value/1000)+'K';
  return String(value);
}

function piField(label,control,hint){
  return '<div class="pi-field"><span class="pi-field-label">'+piEsc(label)+'</span>'+control
    +(hint?'<p class="pi-hint">'+piEsc(hint)+'</p>':'')+'</div>';
}

// One provider card: identity, endpoint, credential reference, model list.
function piCard(provider){
  var models=(provider.models||[]).map(function(model){
    var notes=[];
    if(model.name&&model.name!==model.id)notes.push(model.id);
    if(Number.isFinite(model.contextWindow))notes.push(piFormatCapacity(model.contextWindow)+' 上下文');
    if(Number.isFinite(model.maxTokens))notes.push(piFormatCapacity(model.maxTokens)+' 输出');
    if(model.reasoning)notes.push('推理');
    if(Array.isArray(model.input)&&model.input.includes('image'))notes.push('图片');
    return '<li>'+piEsc(model.name||model.id)+(notes.length?'<span class="muted"> — '+piEsc(notes.join(' · '))+'</span>':'')+'</li>';
  }).join('');
  var badges=[];
  if(provider.credentialRef)badges.push('<span class="pi-tag">'+piEsc(provider.credentialRef)+'</span>');
  if(provider.compat)badges.push('<span class="pi-tag pi-tag-ok">端点兼容</span>');
  return '<div class="pi-card" data-pi-provider="'+piEsc(provider.id)+'">'
    +'<div class="pi-card-head"><div class="pi-card-identity"><b>'+piEsc(provider.name||provider.id)+'</b>'
    +'<small>'+piEsc(provider.id)+' · '+piEsc(provider.api||'')+'</small></div>'
    +'<div class="pi-card-actions">'+badges.join('')
    +'<button type="button" class="pi-link" data-pi-action="edit" data-provider-id="'+piEsc(provider.id)+'">编辑</button>'
    +'<button type="button" class="pi-link pi-danger" data-pi-action="delete" data-provider-id="'+piEsc(provider.id)+'">删除</button>'
    +'</div></div>'
    +'<p class="pi-endpoint">'+piEsc(provider.baseUrl||'')+'</p>'
    +'<ul class="pi-models">'+(models||'<li class="muted">使用端点自带目录</li>')+'</ul></div>';
}

function piPanel(){
  var providers=Array.isArray(piCache.providers)?piCache.providers:[];
  var cards=providers.map(piCard).join('');
  return '<section class="panel harness-switch-section" data-pi-providers data-harness-pane="pi">'
    +'<div class="panel-head"><div><h3>Pi</h3>'
    +'<small class="muted">供应商与模型写在 Pi 自己的 models.json</small></div>'
    +'<button type="button" class="primary" data-pi-action="new">新增供应商</button></div>'
    +'<p data-pi-message class="muted" role="status">正在读取 Pi 配置…</p>'
    +'<div data-pi-list>'+(cards||'<div class="empty">还没有 Pi 供应商。</div>')+'</div>'
    +'</section>';
}

// A model row, laid out like the DSH catalog row: drag handle, id, display name,
// a chevron for the advanced fields, and a delete icon. The advanced block holds
// capacity, output limit and input types.
function piModelRow(model){
  model=model||{};
  var input=Array.isArray(model.input)?model.input:['text'];
  var expanded=Number.isFinite(model.contextWindow)||Number.isFinite(model.maxTokens)||input.includes('image');
  return '<div class="pi-model-entry" data-pi-model-row>'
    +'<div class="pi-model-row">'
    +'<span class="pi-grip" draggable="true" aria-hidden="true" title="拖动排序">≡</span>'
    +'<input class="pi-input" data-field="id" value="'+piEsc(model.id||'')+'" placeholder="模型 id" aria-label="模型 id" required maxlength="160" autocomplete="off" spellcheck="false">'
    +'<input class="pi-input" data-field="name" value="'+piEsc(model.name||'')+'" placeholder="显示名称" aria-label="显示名称" maxlength="200">'
    +'<button type="button" class="pi-chevron" data-pi-action="toggle-advanced" aria-label="更多设置" title="更多设置" aria-expanded="'+(expanded?'true':'false')+'">'+(expanded?'⌄':'›')+'</button>'
    +'<button type="button" class="pi-trash" data-pi-action="remove-model" aria-label="删除模型" title="删除模型">🗑</button>'
    +'</div>'
    +'<div class="pi-model-advanced"'+(expanded?'':' hidden')+'>'
    +'<label class="pi-model-field"><span>上下文窗口</span><input class="pi-input" data-field="contextWindow" value="'+piEsc(Number.isFinite(model.contextWindow)?piFormatCapacity(model.contextWindow):'')+'" placeholder="如 128K 或 128000"></label>'
    +'<label class="pi-model-field"><span>最大输出</span><input class="pi-input" data-field="maxTokens" value="'+piEsc(Number.isFinite(model.maxTokens)?piFormatCapacity(model.maxTokens):'')+'" placeholder="留空用端点默认"></label>'
    +'<div class="pi-model-field"><span>输入类型</span><div class="pi-input-choices">'
    +'<label><input type="checkbox" checked disabled> 文本</label>'
    +'<label><input type="checkbox" data-field="image" '+(input.includes('image')?'checked':'')+'> 图片</label>'
    +'</div></div>'
    +'<div class="pi-model-field"><span>扩展能力</span><div class="pi-input-choices">'
    +'<label><input type="checkbox" data-field="reasoning" '+(model.reasoning?'checked':'')+'> 支持推理</label>'
    +'</div></div>'
    +'</div></div>';
}

// The dialog body. Layout follows the DSH provider card: the write-only key sits
// at the top because that is the one thing an existing provider usually needs;
// everything else lives under a 自定义设置 disclosure; the model catalog carries
// its own tool row (恢复默认模型 / 获取可用模型) and one row per model.
function piEditorBody(provider){
  provider=provider||{};
  var protocols=['openai-completions','openai-responses','anthropic-messages','google-generative-ai','mistral-conversations'];
  var models=provider.models&&provider.models.length?provider.models:[{}];
  var editing=Boolean(provider.id);
  var keyPlaceholder=provider.credentialRef?'留空沿用 '+provider.credentialRef:'留空沿用已保存凭据';
  return '<div class="pi-editor">'
    // route id first: it is the address everything else is stored under
    +piField('供应商标识',
      '<input class="pi-input" name="providerId" value="'+piEsc(provider.id||'')+'" placeholder="acme-gateway" required pattern="[A-Za-z0-9][A-Za-z0-9._-]*" maxlength="64" autocomplete="off" spellcheck="false"'+(editing?' readonly':'')+'>',
      editing?'Pi 以这个标识存放模型，保存后不可修改。':'用于 pi::标识/模型。')
    +piField('API 密钥',
      '<input class="pi-input" name="apiKey" type="password" value="" placeholder="'+piEsc(keyPlaceholder)+'" autocomplete="new-password">',
      '只写入凭据存储，配置文件里保存的是引用。')
    +'<details class="pi-customized"'+(editing?' open':'')+'>'
    +'<summary class="pi-customized-summary">自定义设置</summary>'
    +piField('显示名称',
      '<input class="pi-input" name="name" value="'+piEsc(provider.name||'')+'" placeholder="'+piEsc(provider.id||'显示名称')+'" maxlength="120" autocomplete="off">')
    +piField('API 地址',
      '<input class="pi-input" name="baseUrl" type="text" value="'+piEsc(provider.baseUrl||'')+'" placeholder="https://example.com/v1" required maxlength="2000" autocomplete="off" spellcheck="false">')
    +piField('API 协议',
      '<select class="pi-input" name="api">'+protocols.map(function(option){
        return '<option value="'+option+'"'+(provider.api===option?' selected':'')+'>'+option+'</option>';
      }).join('')+'</select>')
    +'</details>'
    +'<div class="pi-catalog">'
    +'<div class="pi-catalog-head"><span>模型目录</span>'
    +'<span class="pi-catalog-tools">'
    +'<button type="button" class="pi-link" data-pi-action="reset-models">恢复默认模型</button>'
    +'<button type="button" class="pi-link" data-pi-action="fetch-models">获取可用模型</button>'
    +'<button type="button" class="pi-link" data-pi-action="fetch-free">导入免费模型</button>'
    +'</span></div>'
    +'<p class="pi-hint">留空表示使用端点自带的模型目录；填写的条目会替换整个目录。</p>'
    +'<div class="pi-model-list" data-pi-models>'+models.map(piModelRow).join('')+'</div>'
    +'<p><button type="button" class="pi-link" data-pi-action="add-model">+ 添加模型</button></p>'
    +'</div>'
    +'</div>';
}

function piReadModels(form){
  return [].slice.call(form.querySelectorAll('[data-pi-model-row]')).map(function(row){
    function value(name){var input=row.querySelector('[data-field="'+name+'"]');return input?input.value.trim():'';}
    function capacity(name){var raw=value(name);if(!raw)return undefined;return piParseCapacity(raw);}
    var model={id:value('id')};
    if(value('name'))model.name=value('name');
    var contextWindow=capacity('contextWindow');
    if(contextWindow!==undefined&&!Number.isNaN(contextWindow))model.contextWindow=contextWindow;
    var maxTokens=capacity('maxTokens');
    if(maxTokens!==undefined&&!Number.isNaN(maxTokens))model.maxTokens=maxTokens;
    model.reasoning=Boolean(row.querySelector('[data-field="reasoning"]').checked);
    model.input=row.querySelector('[data-field="image"]').checked?['text','image']:['text'];
    return model;
  });
}

function piBind(root,api){
  var section=root.querySelector('[data-pi-providers]');
  if(!section)return function(){};
  var disposed=false;

  // The panel owns its data: /api/harnesses carries no pi section, so waiting for
  // a host render pass to hand it over left the panel permanently loading.
  function paint(data){
    piCache=data&&Array.isArray(data.providers)?data:{providers:[]};
    var target=document.querySelector('[data-pi-providers] [data-pi-list]');
    if(target){
      var cards=piCache.providers.map(piCard).join('');
      target.innerHTML=cards||'<div class="empty">还没有 Pi 供应商。</div>';
    }
  }
  function note(message){
    var node=document.querySelector('[data-pi-message]');
    if(node)node.textContent=message;
  }
  async function reload(){
    try{paint(await api('pi/providers'));note('');}
    catch(error){note('读取 Pi 配置失败：'+(error.message||error));}
  }
  void reload();

  function openEditor(provider){
    var editing=Boolean(provider&&provider.id);
    o9(editing?'编辑 Pi 供应商':'新增 Pi 供应商',piEditorBody(provider),async function(data){
      var form=document.querySelector('#modal form');
      var models=form?piReadModels(form).filter(function(model){return model.id;}):[];
      var body={
        providerId:String(data.get('providerId')||'').trim(),
        baseUrl:String(data.get('baseUrl')||'').trim(),
        api:String(data.get('api')||'openai-completions'),
        models:models,
      };
      var name=String(data.get('name')||'').trim();if(name)body.name=name;
      var key=String(data.get('apiKey')||'').trim();if(key)body.apiKey=key;
      await api('pi/providers/save',body);
      paint(await api('pi/providers'));
      note('Pi 供应商已保存，新建会话即可选用');
    },'保存',{refreshAfter:false});

    var form=document.querySelector('#modal form');
    if(!form)return;
    if(editing){var idField=form.querySelector('[name="providerId"]');if(idField)idField.readOnly=true;}

    // Reorder model rows by dragging the grip. The models array is the profile's
    // order, so this is the only way to control the picker's sequence.
    var dragged=null;
    form.addEventListener('dragstart',function(event){
      var grip=event.target.closest('.pi-grip');
      if(!grip){return;}
      dragged=grip.closest('[data-pi-model-row]');
      if(!dragged){return;}
      dragged.classList.add('pi-dragging');
      if(event.dataTransfer){event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('text/plain','');}
    });
    form.addEventListener('dragover',function(event){
      if(!dragged)return;
      var over=event.target.closest('[data-pi-model-row]');
      if(!over||over===dragged)return;
      event.preventDefault();
      var box=over.parentElement;
      var rows=[].slice.call(box.children).filter(function(node){return node.matches('[data-pi-model-row]');});
      var from=rows.indexOf(dragged),to=rows.indexOf(over);
      if(from<0||to<0)return;
      // Insert before or after depending on which half of the target we are over.
      var rect=over.getBoundingClientRect();
      var after=event.clientY>rect.top+rect.height/2;
      if(after)box.insertBefore(dragged,over.nextSibling);else box.insertBefore(dragged,over);
    });
    form.addEventListener('dragend',function(){
      if(dragged)dragged.classList.remove('pi-dragging');
      dragged=null;
    });

    form.addEventListener('click',function(event){
      var button=event.target.closest('[data-pi-action]');
      if(!button)return;
      var action=button.dataset.piAction;
      var box=form.querySelector('[data-pi-models]');
      if(action==='add-model'&&box){box.insertAdjacentHTML('beforeend',piModelRow());return;}
      if(action==='reset-models'&&box){
        // Empty the list to one blank row: an empty models array means "use the
        // endpoint's own catalog", which is what 恢复默认模型 asks for.
        box.innerHTML=piModelRow();
        return;
      }
      if(action==='fetch-free'){
        // Pi's built-in free models need no key and no endpoint of their own, so
        // there is nothing for the user to type before picking them. The list
        // carries each entry's context window and capabilities so a picked model
        // does not arrive as a bare id.
        var freeNote=form.querySelector('.pi-fetch-note');
        if(!freeNote){
          freeNote=document.createElement('p');
          freeNote.className='pi-hint pi-fetch-note';
          box.parentElement.insertBefore(freeNote,box);
        }
        freeNote.textContent='正在读取 Pi 内置免费模型…';
        button.disabled=true;
        api('pi/providers/builtin-free')
          .then(function(result){
            button.disabled=false;
            var entries=Array.isArray(result.models)?result.models:[];
            if(!entries.length){freeNote.textContent='没有找到免费模型。';return;}
            freeNote.textContent=result.message||('已找到 '+entries.length+' 个免费模型');
            // The rows below only store a model id, while a free candidate is
            // keyed by provider/id; record the bare id so an already-present
            // model is marked as taken whichever provider it came from.
            var taken={};
            [].slice.call(box.querySelectorAll('[data-pi-model-row]')).forEach(function(row){
              var field=row.querySelector('[data-field="id"]');
              if(field&&field.value.trim())taken[field.value.trim()]=true;
            });
            var existing=form.querySelector('.pi-candidates');
            if(existing)existing.remove();
            var list=document.createElement('div');
            list.className='pi-candidates';
            list.innerHTML='<p class="pi-hint">点选要加入目录的免费模型：</p><div class="pi-candidate-list">'
              +entries.map(function(entry){
                // A free model can exist under more than one built-in provider
                // (opencode/beam-free and opencode-go/beam-free), so the picker
                // value has to carry the provider too — otherwise selecting one
                // row selects both and the catalog gets duplicate ids.
                var key=entry.provider?entry.provider+'/'+entry.id:entry.id;
                var attrs=' data-candidate="'+piEsc(key)+'"'
                  +' data-candidate-id="'+piEsc(entry.id)+'"'
                  +' data-candidate-name="'+piEsc(entry.name||entry.id)+'"'
                  +(Number.isFinite(entry.contextWindow)?' data-candidate-context="'+entry.contextWindow+'"':'')
                  +(entry.reasoning?' data-candidate-reasoning="1"':'')
                  +(Array.isArray(entry.input)&&entry.input.includes('image')?' data-candidate-image="1"':'');
                var note=[];
                if(entry.provider)note.push(entry.provider);
                if(Number.isFinite(entry.contextWindow))note.push(piFormatCapacity(entry.contextWindow)+' 上下文');
                if(entry.reasoning)note.push('推理');
                return '<label class="pi-candidate"><input type="checkbox"'+attrs+(taken[key]||taken[entry.id]?' checked disabled':'')+'> <span>'+piEsc(key)
                  +(note.length?'<small class="muted"> — '+piEsc(note.join(' · '))+'</small>':'')+'</span></label>';
              }).join('')+'</div>'
              +'<p><button type="button" class="pi-link" data-pi-action="add-candidates">加入所选模型</button></p>';
            box.parentElement.insertBefore(list,box);
          })
          .catch(function(error){button.disabled=false;freeNote.textContent=error.message||String(error);});
        return;
      }
      if(action==='fetch-models'){
        var note=form.querySelector('.pi-fetch-note');
        if(!note){
          note=document.createElement('p');
          note.className='pi-hint pi-fetch-note';
          box.parentElement.insertBefore(note,box);
        }
        var baseUrl=(form.querySelector('[name="baseUrl"]')||{}).value||'';
        var apiKey=(form.querySelector('[name="apiKey"]')||{}).value||'';
        var providerId=(form.querySelector('[name="providerId"]')||{}).value||'';
        if(!baseUrl.trim()){note.textContent='请先填写接口地址。';return;}
        note.textContent='正在向端点请求模型列表…';
        button.disabled=true;
        api('pi/providers/probe',{baseUrl:baseUrl.trim(),apiKey:apiKey.trim()||undefined,providerId:providerId.trim()||undefined})
          .then(function(result){
            button.disabled=false;
            var candidates=Array.isArray(result.models)?result.models:[];
            if(!candidates.length){note.textContent='端点没有返回模型。';return;}
            note.textContent=result.message||('已获取 '+candidates.length+' 个模型');
            // Show the reply as a pick list: nothing is written behind the user.
            var existing={};
            [].slice.call(box.querySelectorAll('[data-pi-model-row]')).forEach(function(row){
              var id=row.querySelector('[data-field="id"]');
              if(id&&id.value.trim())existing[id.value.trim()]=true;
            });
            var list=form.querySelector('.pi-candidates');
            if(!list){
              list=document.createElement('div');
              list.className='pi-candidates';
              box.parentElement.insertBefore(list,box);
            }
            list.innerHTML='<p class="pi-hint">点选要加入目录的模型：</p><div class="pi-candidate-list">'
              +candidates.map(function(id){
                return '<label class="pi-candidate"><input type="checkbox" data-candidate="'+piEsc(id)+'"'+(existing[id]?' checked disabled':'')+'> <span>'+piEsc(id)+'</span></label>';
              }).join('')+'</div>'
              +'<p><button type="button" class="pi-link" data-pi-action="add-candidates">加入所选模型</button></p>';
          })
          .catch(function(error){button.disabled=false;note.textContent=error.message||String(error);});
        return;
      }
      if(action==='add-candidates'){
        var pick=form.querySelector('.pi-candidates');
        if(!pick)return;
        var rows=box.querySelectorAll('[data-pi-model-row]');
        var blank=rows.length===1&&!rows[0].querySelector('[data-field="id"]').value.trim();
        if(blank)box.innerHTML='';
        [].slice.call(pick.querySelectorAll('[data-candidate]:checked:not([disabled])')).forEach(function(input){
          // The free-model picker carries the full entry on the checkbox, so the
          // row arrives with its context window and capabilities already filled
          // in; the endpoint probe only knows ids and sends those instead.
          // piModelRow gates its advanced block on Number.isFinite, so the
          // context window has to be a number here, not the attribute string.
          var modelId=input.dataset.candidateId||input.dataset.candidate;
          var context=Number(input.dataset.candidateContext);
          box.insertAdjacentHTML('beforeend',piModelRow({
            id:modelId,
            name:input.dataset.candidateName||modelId,
            ...(Number.isFinite(context)&&context>0?{contextWindow:context}:{}),
            reasoning:input.dataset.candidateReasoning==='1',
            input:input.dataset.candidateImage==='1'?['text','image']:['text'],
          }));
        });
        pick.remove();
        var n=form.querySelector('.pi-fetch-note');
        if(n)n.textContent='已加入所选模型，保存后生效。';
        return;
      }
      if(action==='remove-model'){
        var row=button.closest('[data-pi-model-row]');
        if(row&&box&&box.querySelectorAll('[data-pi-model-row]').length>1)row.remove();
        return;
      }
      if(action==='toggle-advanced'){
        var entry=button.closest('[data-pi-model-row]');
        var advanced=entry?entry.querySelector('.pi-model-advanced'):null;
        if(advanced){advanced.hidden=!advanced.hidden;button.textContent=advanced.hidden?'▸':'▾';}
      }
    });
  }

  async function click(event){
    var button=event.target.closest('[data-pi-action]');
    if(!button||!section.contains(button))return;
    var action=button.dataset.piAction;
    if(action==='new'){openEditor(null);return;}
    if(action==='edit'){
      openEditor((piCache.providers||[]).find(function(item){return item.id===button.dataset.providerId;}));
      return;
    }
    if(action==='delete'){
      var id=button.dataset.providerId;
      if(!(await (window.__cmcConfirmDialog?window.__cmcConfirmDialog('删除供应商“'+id+'”及其全部模型？',{confirmLabel:'确认删除',danger:true}):Promise.resolve(window.confirm('删除供应商“'+id+'”及其全部模型？')))))return;
      api('pi/providers/remove',{providerId:id})
        .then(function(){return api('pi/providers');})
        .then(function(fresh){paint(fresh);note('供应商已删除');})
        .catch(function(error){note(error.message||String(error));});
    }
  }
  section.addEventListener('click',click);
  return function(){disposed=true;section.removeEventListener('click',click);};
}
`;

const OPENCODE_HEAD = 'function lt(e){if(!e)return' + Q + '<section class="panel"><h3>OpenCode</h3>';
apply('panel', OPENCODE_HEAD, PANEL + '\n' + OPENCODE_HEAD);

apply('render-filter',
  'a!=="claude"&&a!=="opencode"&&M9.apps?.[a]?.profiles?.length',
  'a!=="claude"&&a!=="opencode"&&(a==="pi"||M9.apps?.[a]?.profiles?.length)');

apply('render-body',
  'return' + BT + '<section class="panel harness-switch-section"><div class="panel-head"><h3>',
  'if(a==="pi")return piPanel();return' + BT + '<section class="panel harness-switch-section"><div class="panel-head"><h3>');

const bindAnchor = 'data-opencode-configuration]");if(!r)return()=>{};';
apply('bind', bindAnchor, bindAnchor + 'piBind(e,t);');

fs.writeFileSync(file, text);
console.log(JSON.stringify({ file: 'dist/app.js', skipped, applied: skipped.length === 0 }));
