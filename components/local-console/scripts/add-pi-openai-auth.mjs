// Add the ChatGPT authorization card to the Pi provider panel (25818).
//
// The gateway console already has this card against its own routes; this
// port only forwards (see src/pi-providers.mjs), so the card speaks to
// /api/pi/openai/* here and never to the gateway port. Behavior mirrors
// server/public/pi-provider-manager.js: loopback hostname only, the
// authorization link only for https://auth.openai.com, an API key is only
// ever replaced through the explicit switch, and only a real OAuth grant
// settles a pending attempt.
//
// Anchors target the live (second) piPanel/piBind pair in dist/app.js —
// the duplicate pair earlier in the bundle is shadowed by these function
// declarations. Idempotent: a step whose result is already present is
// skipped, and a missing anchor fails the build instead of shipping
// without the card.

import fs from 'node:fs';

const file = new URL('../dist/app.js', import.meta.url);
let text = fs.readFileSync(file, 'utf8');

function apply(label, before, after) {
  if (text.includes(after)) return;
  const count = text.split(before).length - 1;
  if (count !== 1) throw Error(`add-pi-openai-auth ${label}: anchor appears ${count} times, expected 1`);
  text = text.replace(before, after);
}

const AUTH_CODE = `
function piOpenAICard(){
  return '<div class="pi-card" data-pi-openai-auth hidden>'
    +'<div class="pi-card-head"><div class="pi-card-identity"><b>ChatGPT 授权</b>'
    +'<small data-pi-openai-status-text></small></div>'
    +'<span class="pi-tag" data-pi-openai-badge>读取中</span></div>'
    +'<p class="pi-hint" data-pi-openai-link-row hidden><a data-pi-openai-anchor target="_blank" rel="noopener noreferrer">在 OpenAI 完成授权</a> '
    +'<button type="button" class="pi-link" data-pi-openai-action="callback-toggle">粘贴跳转地址</button></p>'
    +'<p class="pi-hint" data-pi-openai-callback-row hidden><label>浏览器最终跳转地址 '
    +'<input class="pi-input" data-pi-openai-callback-url type="url" autocomplete="off" spellcheck="false" placeholder="粘贴地址栏里的完整跳转地址"></label> '
    +'<button type="button" class="pi-link" data-pi-openai-action="callback-submit">提交跳转地址</button></p>'
    +'<div class="pi-card-actions">'
    +'<button type="button" class="pi-link" data-pi-openai-action="sign-in">使用 ChatGPT 登录</button>'
    +'<button type="button" class="pi-link" data-pi-openai-action="switch" hidden>改用 ChatGPT 登录</button>'
    +'<button type="button" class="pi-link" data-pi-openai-action="check" hidden>检查授权</button>'
    +'<button type="button" class="pi-link" data-pi-openai-action="refresh" hidden>刷新模型</button>'
    +'<button type="button" class="pi-link" data-pi-openai-action="sign-out" hidden>退出授权</button>'
    +'<button type="button" class="pi-link" data-pi-openai-action="cancel" hidden>取消授权</button>'
    +'</div></div>';
}

function piOpenAIBind(section,api,reload,note){
  var card=section.querySelector('[data-pi-openai-auth]');
  if(!card||section.dataset.piOpenaiBound)return function(){};
  section.dataset.piOpenaiBound='1';
  var loopback=['127.0.0.1','localhost','::1'].indexOf(location.hostname)>=0;
  var openAI=null,authProblem='',attemptOpen=false,signingIn=false,checking=false,refreshing=false,callbackRequired=false,busy=false;
  function $(selector){return card.querySelector(selector);}
  function setHidden(selector,hidden){var node=$(selector);if(node)node.hidden=hidden;}
  function trusted(value){
    try{var url=new URL(value);return url.protocol==='https:'&&url.origin==='https://auth.openai.com';}
    catch(error){return false;}
  }
  function statusText(value){
    if(!value||!value.authorized)return '';
    if(value.authType==='oauth'&&value.subscription)return value.expiresAt?'授权到 '+String(value.expiresAt).slice(0,10)+' 到期。':'';
    if(value.authType==='oauth')return '该授权不含 ChatGPT 方案用量，模型可能无法调用。';
    return '当前使用 API Key。';
  }
  function badgeText(value){
    if(!value)return '读取中';
    if(!value.authorized)return '未授权';
    if(value.authType==='oauth'&&value.subscription)return 'ChatGPT 订阅';
    if(value.authType==='oauth')return '已登录';
    return 'API Key';
  }
  function settles(value){return Boolean(value&&value.authorized&&value.authType==='oauth');}
  function render(){
    card.hidden=!loopback;
    if(!loopback)return;
    var authorized=Boolean(openAI&&openAI.authorized);
    var keyActive=authorized&&openAI.authType==='api_key';
    $('[data-pi-openai-badge]').textContent=authProblem?'未授权':keyActive?badgeText(openAI):signingIn?'授权中':badgeText(openAI);
    $('[data-pi-openai-status-text]').textContent=authProblem||(signingIn?(keyActive?statusText(openAI):''):statusText(openAI));
    setHidden('[data-pi-openai-action="sign-in"]',authorized||attemptOpen);
    setHidden('[data-pi-openai-action="switch"]',!keyActive||attemptOpen);
    setHidden('[data-pi-openai-action="check"]',!attemptOpen);
    setHidden('[data-pi-openai-action="refresh"]',!(authorized&&openAI.authType==='oauth'));
    setHidden('[data-pi-openai-action="sign-out"]',!authorized);
    setHidden('[data-pi-openai-action="cancel"]',!attemptOpen);
    var anchor=$('[data-pi-openai-anchor]');
    setHidden('[data-pi-openai-link-row]',!signingIn||!trusted(anchor.dataset.url||''));
    setHidden('[data-pi-openai-callback-row]',!(signingIn&&callbackRequired));
    setHidden('[data-pi-openai-action="callback-toggle"]',!signingIn);
    $('[data-pi-openai-action="sign-in"]').disabled=attemptOpen||refreshing||busy;
    $('[data-pi-openai-action="switch"]').disabled=attemptOpen||refreshing||busy;
    $('[data-pi-openai-action="check"]').disabled=checking;
    $('[data-pi-openai-action="refresh"]').disabled=refreshing||attemptOpen;
    $('[data-pi-openai-action="sign-out"]').disabled=attemptOpen||refreshing||busy||signingIn;
    $('[data-pi-openai-action="cancel"]').disabled=!attemptOpen||busy;
    $('[data-pi-openai-action="callback-submit"]').disabled=!signingIn||busy;
    $('[data-pi-openai-action="callback-toggle"]').disabled=!signingIn;
  }
  function endSignIn(){
    signingIn=false;callbackRequired=false;
    var anchor=$('[data-pi-openai-anchor]');
    delete anchor.dataset.url;anchor.removeAttribute('href');
    $('[data-pi-openai-callback-url]').value='';
  }
  function startSignIn(authorizationUrl){
    var anchor=$('[data-pi-openai-anchor]');
    attemptOpen=true;
    if(!trusted(authorizationUrl)){
      delete anchor.dataset.url;anchor.removeAttribute('href');
      signingIn=false;callbackRequired=false;
      authProblem='授权地址不是 OpenAI 官方页面。可取消后重试。';
      render();return;
    }
    authProblem='';anchor.dataset.url=authorizationUrl;anchor.href=authorizationUrl;signingIn=true;callbackRequired=false;render();
  }
  async function checkAuthorization(){
    if(checking)return;checking=true;render();
    try{
      var result=await api('pi/openai/status');
      authProblem='';openAI=result.status||null;
      if(settles(openAI)){attemptOpen=false;endSignIn();}
    }catch(error){authProblem='读取 ChatGPT 授权状态失败：'+(error.message||String(error));}
    finally{checking=false;render();}
  }
  async function load(){
    if(!loopback){card.hidden=true;return;}
    card.hidden=false;
    try{
      var result=await api('pi/openai/status');
      authProblem='';openAI=result.status||null;
      if(settles(openAI)){attemptOpen=false;endSignIn();}
    }catch(error){authProblem='读取 ChatGPT 授权状态失败：'+(error.message||String(error));}
    render();
  }
  async function beginSignIn(button){
    if(attemptOpen||busy)return;busy=true;button.disabled=true;
    try{
      var result=await api('pi/openai/sign-in',{});
      openAI=result.status||openAI;
      startSignIn(result.authorizationUrl||'');
    }catch(error){authProblem='开始 ChatGPT 授权失败：'+(error.message||String(error));render();}
    finally{busy=false;render();}
  }
  async function onClick(event){
    var button=event.target.closest('[data-pi-openai-action]');
    if(!button||!card.contains(button))return;
    var action=button.dataset.piOpenaiAction;
    if(action==='sign-in'||action==='switch'){await beginSignIn(button);return;}
    if(action==='check'){void checkAuthorization();return;}
    if(action==='cancel'){
      if(!attemptOpen||busy)return;busy=true;button.disabled=true;
      try{
        var cancelled=await api('pi/openai/sign-in/cancel',{});
        openAI=cancelled.status||null;authProblem='';attemptOpen=false;endSignIn();render();note('已取消 OpenAI 授权');
      }catch(error){note(error.message||String(error));}
      finally{busy=false;render();}
      return;
    }
    if(action==='callback-toggle'){
      if(!signingIn)return;callbackRequired=true;render();
      var field=$('[data-pi-openai-callback-url]');if(field)field.focus();
      return;
    }
    if(action==='callback-submit'){
      var input=$('[data-pi-openai-callback-url]');var value=input.value.trim();
      if(!value){note('请粘贴浏览器最终的跳转地址');return;}
      if(!/^https?:\\/\\//i.test(value)){note('跳转地址必须以 http:// 或 https:// 开头');return;}
      if(busy)return;busy=true;button.disabled=true;
      try{
        var submitted=await api('pi/openai/sign-in/callback',{url:value});
        openAI=submitted.status||null;attemptOpen=false;endSignIn();render();
        await reload();note('ChatGPT 授权已完成');
      }catch(error){note(error.message||String(error));}
      finally{input.value='';busy=false;render();}
      return;
    }
    if(action==='refresh'){
      if(refreshing||attemptOpen)return;refreshing=true;render();
      try{
        var refreshed=await api('pi/openai/models/refresh',{});
        openAI=refreshed.status||openAI;render();
        await reload();note('已刷新 '+(refreshed.models?refreshed.models.length:0)+' 个 OpenAI 模型');
      }catch(error){note(error.message||String(error));}
      finally{refreshing=false;render();}
      return;
    }
    if(action==='sign-out'){
      if(signingIn||busy)return;busy=true;button.disabled=true;
      try{
        var signedOut=await api('pi/openai/sign-out',{});
        openAI=signedOut.status||null;attemptOpen=false;endSignIn();render();
        await reload();note('已退出 ChatGPT 授权');
      }catch(error){note(error.message||String(error));}
      finally{busy=false;render();}
    }
  }
  function onFocus(){if(attemptOpen&&!checking&&loopback)void checkAuthorization();}
  card.addEventListener('click',onClick);
  window.addEventListener('focus',onFocus);
  render();void load();
  return function(){
    card.removeEventListener('click',onClick);
    window.removeEventListener('focus',onFocus);
    delete section.dataset.piOpenaiBound;
  };
}
`;

apply('functions', 'function piCard(provider){', AUTH_CODE + '\nfunction piCard(provider){');

const messageAnchor = `+'<p data-pi-message class="muted" role="status">正在读取 Pi 配置…</p>'`;
apply('card-in-panel', messageAnchor, messageAnchor + '+piOpenAICard()');

apply('dispose-var', 'var disposed=false;', 'var disposed=false,piOpenAIDispose=null;');

apply('bind-call', 'void reload();', 'void reload();piOpenAIDispose=piOpenAIBind(section,api,reload,note);');

apply('dispose-call',
  "return function(){disposed=true;section.removeEventListener('click',click);};",
  "return function(){disposed=true;section.removeEventListener('click',click);if(piOpenAIDispose)piOpenAIDispose();};");

fs.writeFileSync(file, text);
console.log(JSON.stringify({ file: 'dist/app.js', patch: 'add-pi-openai-auth' }));
