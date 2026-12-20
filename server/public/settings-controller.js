/** Owns settings hydration and save races; model catalog loading remains shared with chat. */
export function createSettingsController({
  state, $, api, run, safeRead, loadModels, fillModelChoices, fillChatEfforts, updateControls, refreshCodex, toast, errorMessage,
}) {
  const huddle=$('huddleSettings'),huddleFields=huddle.querySelector('fieldset');
  const huddlePath='/api/mobile-management/huddle/settings';
  let currentHuddle,huddleDirty=false,huddleSaving=false,huddleRevision=0,huddleGeneration;
  function fillHuddle(data){
    currentHuddle=data;
    for(const field of huddle.querySelectorAll('input')){
      if(field.type==='checkbox')field.checked=data[field.name];
      else field.value=data[field.name];
    }
    huddleFields.disabled=false;
    huddleDirty=false;
  }
  huddle.oninput=()=>{huddleDirty=true;$('huddleStatus').textContent='有未保存的更改';};
  huddle.onsubmit=event=>{
    event.preventDefault();
    if(!currentHuddle||huddleSaving)return;
    const patch={};
    for(const field of huddle.querySelectorAll('input')){
      const value=field.type==='checkbox'?field.checked:field.valueAsNumber;
      if(currentHuddle[field.name]!==value)patch[field.name]=value;
    }
    if(!Object.keys(patch).length){huddleDirty=false;$('huddleStatus').textContent='已保存';return;}
    const generation=state.generation;
    huddleRevision++;
    huddleSaving=huddleFields.disabled=true;
    $('huddleStatus').textContent='保存中…';
    run(async()=>{
      try{
        const result=await api(huddlePath,{method:'POST',body:patch});
        if(generation!==state.generation)return;
        fillHuddle(result);
        $('huddleStatus').textContent='已保存';
      }catch(error){$('huddleStatus').textContent=errorMessage(error);}
      finally{huddleSaving=false;huddleFields.disabled=generation!==state.generation;}
    });
  };
  async function loadSettings(afterSave=false) {
    if(state.settingsSaving&&!afterSave)return;
    const generation=state.generation,request=state.settingsRequest=(state.settingsRequest||0)+1;
    const initialSettings=!state.settingsLoaded;
    state.settingsLoaded=false;state.rawSettingsLoaded=false;updateControls();
    $('settingsLoadStatus').hidden=false;$('settingsLoadMessage').textContent='正在读取设置…';$('retrySettings').hidden=true;
    if(huddleGeneration!==generation){
      huddleGeneration=generation;huddleRevision++;currentHuddle=undefined;huddleDirty=false;
      huddle.reset();huddleFields.disabled=true;
    }
    const revision=huddleRevision;
    if(!huddleDirty&&!huddleSaving)huddleFields.disabled=true;
    const [modelsResult,settingsResult, rawResult, summaryResult, remoteApprovalResult, capacityRetryResult,harnessAccessResult,huddleResult] = await Promise.allSettled([
      loadModels(),
      api("/api/settings/user"),
      api("/api/settings/user/raw"),
      api("/api/settings/approval-summary"),
      api("/api/settings/remote-approval"),
      api('/api/settings/capacity-retry'),
      api('/api/settings/harness-access'),
      api(huddlePath),
    ]);
    if(generation!==state.generation||request!==state.settingsRequest)return;
    state.settingsLoaded=settingsResult.status==='fulfilled'&&modelsResult.status==='fulfilled';
    state.rawSettingsLoaded=rawResult.status==='fulfilled';
    if (settingsResult.status === "fulfilled") {
      state.settings = settingsResult.value.settings || {};
      if (!state.settingsDirty) fillSettings();
      if (initialSettings && !state.threadId && state.harness==='codex' && !safeRead('cmc.model.codex') && !safeRead('cmc.model') && state.models.some(m=>m.model===state.settings.model))
        $("chatModel").value = state.settings.model || "";
      fillChatEfforts();
    }
    if (rawResult.status === "fulfilled" && !state.rawDirty) {
      $("configPath").textContent = rawResult.value.config.path;
      $("rawConfig").value = rawResult.value.config.content;
    }
    if (summaryResult.status === "fulfilled")
      $("approvalSummary").textContent = summaryResult.value.summary.summary;
    else $('approvalSummary').textContent='摘要读取失败';
    if(remoteApprovalResult.status==='fulfilled')$('settingRemoteAutoApproval').checked=remoteApprovalResult.value.desktopAutoApprove===true;
    if(capacityRetryResult.status==='fulfilled')$('settingCapacityRetry').checked=capacityRetryResult.value.enabled===true;
    if(!huddleDirty&&!huddleSaving&&revision===huddleRevision){
      if(huddleResult.status==='fulfilled'){fillHuddle(huddleResult.value);$('huddleStatus').textContent='';}
      else $('huddleStatus').textContent='读取失败，请重试';
    }
    if(harnessAccessResult.status==='fulfilled')renderHarnessAccess(harnessAccessResult.value);
    const errors=[[huddleResult,'Huddle'],[modelsResult,'模型'],[settingsResult,'普通设置'],[rawResult,'完整配置'],[summaryResult,'审批摘要'],[remoteApprovalResult,'远程审批状态'],[capacityRetryResult,'自动重试']].filter(([result])=>result.status==='rejected').map(([result,label])=>label+'：'+errorMessage(result.reason));
    $('settingsLoadStatus').hidden=!errors.length;$('settingsLoadMessage').textContent=errors.length?'部分设置未读取成功。'+errors.join('；'):'';$('retrySettings').hidden=!errors.length;
    updateControls();
    await refreshCodex();
    return {errors};
  }

  function renderHarnessAccess(result){
    const container=$('harnessPublicAccess');container.replaceChildren();
    for(const agent of result.agents||[]){
      const label=document.createElement('label');label.className='switch-row';
      const name=document.createElement('span');name.textContent=agent.name;
      const input=document.createElement('input');input.type='checkbox';input.setAttribute('role','switch');input.checked=agent.enabled;input.dataset.harnessPublic=agent.agent;
      input.onchange=()=>run(async()=>{
        input.disabled=true;
        try{await api('/api/settings/harness-access',{method:'PUT',body:{agents:{[agent.agent]:input.checked}}});await loadModels();}
        catch(error){input.checked=!input.checked;throw error;}
        finally{input.disabled=false;}
      });
      label.append(name,input);container.append(label);
    }
  }
  const settingsFields = {
    model: "settingModel",
    reasoningEffort: "settingEffort",
    modelProvider: "settingProvider",
    providerBaseUrl: "settingBaseUrl",
    approvalPolicy: "settingApproval",
    sandboxMode: "settingSandbox",
    networkAccess: "settingNetwork",
    disableResponseStorage: "settingStorage",
  };
  // modelProvider/providerBaseUrl are dead display fields: readSettingsForm
  // never submits them (they are only writable via the raw config editor), so
  // stop filling them and hide the labels instead of showing values that look
  // editable but are not.
  for (const id of [settingsFields.modelProvider, settingsFields.providerBaseUrl]) {
    const field = $(id);
    if (field) {
      // Test DOM doubles stub fields without closest(); the real DOM always
      // has it, so guard instead of assuming.
      if (typeof field.closest === "function") field.closest("label").hidden = true;
      field.tabIndex = -1;
    }
  }
  function fillSettings() {
    for (const [key, id] of Object.entries(settingsFields)) {
      if (key === "modelProvider" || key === "providerBaseUrl") continue;
      const field = $(id);
      if (field.type === "checkbox") field.checked = Boolean(state.settings[key]);
      else {
        const value = state.settings[key] || "";
        if (key !== 'model' &&
          field.tagName === "SELECT" &&
          !Array.from(field.options).some((o) => o.value === value)
        )
          field.add(new Option(value, value));
        field.value = value;
      }
    }
    fillModelChoices();
  }
  function readSettingsForm(){
    const settings = {};
    for (const [key, id] of Object.entries(settingsFields))
      if(key!=='modelProvider' && key!=='providerBaseUrl')
      settings[key] = $(id).type === "checkbox" ? $(id).checked : $(id).value;
    return settings;
  }
  async function refreshSavedSettings(message,generation){
    try{const result=await loadSettings(true);if(generation===state.generation)toast(result?.errors?.length?message+'，部分设置读取失败，请在设置页重试。':message,Boolean(result?.errors?.length));}
    catch(error){if(generation===state.generation)toast(message+'，设置刷新失败：'+errorMessage(error),true);}
  }
  async function saveSettings() {
    if (!state.settingsLoaded||state.settingsSaving) return;
    const settings=readSettingsForm(),generation=state.generation;
    state.settingsSaving=true;state.settingsRequest=(state.settingsRequest||0)+1;updateControls();
    try{
    const result = await api("/api/settings/user", {
      method: "PUT",
      body: settings,
    });
    if(generation!==state.generation)return;
    state.settings = result.settings;
    state.settingsDirty = JSON.stringify(readSettingsForm())!==JSON.stringify(settings);
    await refreshSavedSettings(state.settingsDirty?'设置已保存，后续修改尚未保存':'设置已保存',generation);
    }finally{state.settingsSaving=false;updateControls();}
  }
  async function saveRawConfig(){
    if(!state.rawSettingsLoaded||state.settingsSaving)return;
    const content=$('rawConfig').value,generation=state.generation;
    state.settingsSaving=true;state.settingsRequest=(state.settingsRequest||0)+1;updateControls();
    try{
      await api('/api/settings/user/raw',{method:'PUT',body:{content}});
      if(generation!==state.generation)return;
      state.rawDirty=$('rawConfig').value!==content;
      await refreshSavedSettings(state.rawDirty?'完整配置已保存，后续修改尚未保存':'完整配置已保存',generation);
    }finally{state.settingsSaving=false;updateControls();}
  }
  for (const id of Object.values(settingsFields))
    $(id).oninput = () => (state.settingsDirty = true);
  $('settingCapacityRetry').onchange=()=>run(async()=>{
    const field=$('settingCapacityRetry');field.disabled=true;
    try{await api('/api/settings/capacity-retry',{method:'PUT',body:{enabled:field.checked}});}
    catch(error){field.checked=!field.checked;throw error;}
    finally{field.disabled=false;}
  });
  $('settingRemoteAutoApproval').onchange=()=>run(async()=>{
    const field=$('settingRemoteAutoApproval');
    field.disabled=true;
    try{await api('/api/settings/remote-approval',{method:'PUT',body:{desktopAutoApprove:field.checked}});}
    catch(error){field.checked=!field.checked;throw error;}
    finally{field.disabled=false;}
  });
  $("rawConfig").oninput = () => (state.rawDirty = true);
  $("saveSettingsBtn").onclick = () => run(saveSettings, $("saveSettingsBtn"));
  $('retrySettings').onclick=()=>run(()=>loadSettings(),$('retrySettings'));
  $("saveRawBtn").onclick = () =>
    run(saveRawConfig, $("saveRawBtn"));

  initSettingsNav();

  return {loadSettings, saveSettings, saveRawConfig};
}

/** Left group navigation for the settings page: click scrolls, scrollspy highlights. */
function initSettingsNav() {
  const page = document.getElementById('settingsPage');
  const nav = page?.querySelector('.settings-nav');
  if (!page || !nav || nav.dataset.navBound) return;
  nav.dataset.navBound = '1';
  let buttons = [...nav.querySelectorAll('[data-settings-nav]')];
  if (!buttons.length) return;
  const setActive = (id) => {
    for (const button of buttons) {
      const on = button.dataset.settingsNav === id;
      button.classList.toggle('active', on);
      if (on) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
  };
  // After click navigation, keep the clicked section highlighted until the
  // user scrolls manually — short sections otherwise hand the highlight to
  // the next section while the smooth scroll is still settling.
  let pinnedId = '';
  const clearPin = () => { pinnedId = ''; };
  // Sections can be added later (model-config mounts its own entry), so the
  // button list, click handlers and section list are rebuilt on nav changes.
  let sections = [];
  const bind = () => {
    buttons = [...nav.querySelectorAll('[data-settings-nav]')];
    for (const button of buttons)
      button.onclick = () => {
        const target = document.getElementById(button.dataset.settingsNav);
        if (!target) return;
        pinnedId = button.dataset.settingsNav;
        setActive(button.dataset.settingsNav);
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
    sections = buttons.map((button) => document.getElementById(button.dataset.settingsNav)).filter(Boolean);
    update();
  };
  page.addEventListener('wheel', clearPin, { passive: true });
  page.addEventListener('touchmove', clearPin, { passive: true });
  // Deterministic scrollspy: the current section is the last one whose top has
  // reached the highlight band. A scroll listener (rAF-throttled) stays correct
  // during smooth scroll navigation, where intersection callbacks arrive late.
  let ticking = false;
  const update = () => {
    ticking = false;
    if (pinnedId) { setActive(pinnedId); return; }
    const band = page.clientHeight * 0.45;
    let best = sections[0];
    for (const section of sections) {
      if (section.getBoundingClientRect().top <= band) best = section;
      else break;
    }
    setActive(best.id);
  };
  page.addEventListener('scroll', () => {
    if (!ticking) { ticking = true; requestAnimationFrame(update); }
  }, { passive: true });
  bind();
  // initSettingsNav runs while the page can still be hidden (all section tops
  // collapse to 0), so re-run whenever the page becomes visible again.
  if ('MutationObserver' in window) {
    const visibility = new MutationObserver(() => { if (!page.hidden) update(); });
    visibility.observe(page, { attributes: true, attributeFilter: ['hidden'] });
    // Later-added nav entries (e.g. the model-config section) join the spy.
    new MutationObserver(() => bind()).observe(nav, { childList: true });
  }
}
