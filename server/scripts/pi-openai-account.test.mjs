// Official OpenAI authorization for Pi is Pi's own Sign in with ChatGPT flow:
// the public OAuth client flow OpenAI documents for open-source, locally hosted
// apps, with the credential persisted in Pi's auth.json. These tests pin the
// parts the gateway owns — reporting that state without leaking tokens, reading
// the authorized account's model catalog, and declaring the provider so Dot can
// list it — plus the interaction contract that keeps Pi's loopback callback
// server from outliving a cancelled sign-in.
//
// The real OAuth round trip (browser consent, loopback callback, token
// exchange) needs a human and is verified manually, not here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PI_OPENAI_PROVIDER,beginPiOpenAISignIn,declarePiOpenAIModels,piOpenAICatalog,piOpenAIStatus,registerPiOpenAIAccountRoutes,signOutPiOpenAI,
} from '../src/services/piOpenAIAccount.ts';
import {piProviderStore} from '../src/services/piProviderStore.ts';

const agentDir=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-pi-openai-'));
const previousAgentDir=process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR=agentDir;
test.after(()=>{
  if(previousAgentDir===undefined)delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR=previousAgentDir;
  fs.rmSync(agentDir,{recursive:true,force:true});
});

const modelsFile=()=>path.join(agentDir,'models.json');
const authFile=()=>path.join(agentDir,'auth.json');
function resetAgentDir(){
  fs.rmSync(authFile(),{force:true});
  fs.rmSync(modelsFile(),{force:true});
}
function modelsJson(){
  return JSON.parse(fs.readFileSync(modelsFile(),'utf8'));
}

const DEVICE_ID='0f8fad5b-d9cb-469f-a165-70867728950e';
const BUILTIN={
  'gpt-6.2-sol':{id:'gpt-6.2-sol',contextWindow:400000,maxTokens:128000,reasoning:true,input:['text','image']},
  'gpt-5.4':{id:'gpt-5.4',contextWindow:272000,maxTokens:128000,reasoning:true,input:['text','image']},
};
const ACCESS_TOKEN='sk-oauth-access-token-value';

// A stand-in for the parts of Pi this module drives. The real module is used in
// the first tests; this one supplies states that a machine without an OpenAI
// sign-in cannot reach.
function fakePi({authorized=true,type='oauth',scopes=['openid','profile','offline_access','resource.invoke','chatgpt.tokens.use.direct'],credential,login,authorizationUrl}={}){
  const calls=[];
  const store=new Map();
  const stored=credential??(authorized&&type==='oauth'?{type:'oauth',access:ACCESS_TOKEN,refresh:'refresh-token-value',expires:Date.now()+3600_000,clientId:'oaiapp_issued',scopes}:undefined);
  if(stored)store.set(PI_OPENAI_PROVIDER,stored);
  let signedIn=authorized;
  const runtime={
    async checkAuth(providerId){calls.push(['checkAuth',providerId]);return signedIn?{type,source:type==='oauth'?'OAuth':'OPENAI_API_KEY'}:undefined;},
    isUsingOAuth(){return false;},
    async getAuth(providerId){calls.push(['getAuth',providerId]);return signedIn&&type==='oauth'?{auth:{apiKey:ACCESS_TOKEN},source:'OAuth'}:undefined;},
    getModel(providerId,id){return BUILTIN[id];},
    async logout(providerId){calls.push(['logout',providerId]);store.delete(providerId);signedIn=false;},
    ...(login?{login:(providerId,authType,interaction,options)=>login({providerId,authType,interaction,options,calls})}:{}),
  };
  return {
    calls,
    module:{
      ModelRuntime:{create:async()=>runtime},
      SettingsManager:{create:()=>({getOrCreateDeviceId:()=>DEVICE_ID})},
      readStoredCredential:(providerId,file)=>{
        assert.equal(file,authFile(),'the credential is read from Pi\'s own auth.json');
        return store.get(providerId);
      },
    },
  };
}

function catalogResponse(models){
  return new Response(JSON.stringify({models}),{status:200,headers:{'content-type':'application/json'}});
}

// --- real Pi installation -------------------------------------------------

test('a machine with no OpenAI credential reports unauthorized, not a placeholder',async()=>{
  resetAgentDir();
  const status=await piOpenAIStatus({agentDir,cwd:agentDir});
  assert.deepEqual(
    {provider:status.provider,authorized:status.authorized,authType:status.authType,subscription:status.subscription,scopes:status.scopes,expiresAt:status.expiresAt,declared:status.declared},
    {provider:'openai',authorized:false,authType:null,subscription:false,scopes:[],expiresAt:null,declared:false},
  );
  assert.equal(status.agentHostId,`urn:uuid:${status.agentHostId.slice('urn:uuid:'.length)}`);
  assert.match(status.agentHostId,/^urn:uuid:[0-9a-f-]{36}$/,'the host id is the documented urn:uuid form');
});

test('without an authorization there is no catalog to invent and nothing to declare',async()=>{
  resetAgentDir();
  await assert.rejects(piOpenAICatalog({agentDir,cwd:agentDir}),/尚未通过 Sign in with ChatGPT 授权/);
  await assert.rejects(declarePiOpenAIModels({agentDir,cwd:agentDir}),/尚未通过 Sign in with ChatGPT 授权/);
  assert.equal(fs.existsSync(modelsFile()),false,'a failed read must not declare a provider');
});

// --- reporting state ------------------------------------------------------

test('status reports the grant shape and never the credential itself',async()=>{
  resetAgentDir();
  const pi=fakePi();
  const status=await piOpenAIStatus({agentDir,cwd:agentDir,module:pi.module});
  assert.equal(status.authorized,true);
  assert.equal(status.authType,'oauth');
  assert.equal(status.subscription,true);
  assert.equal(status.agentHostId,`urn:uuid:${DEVICE_ID}`);
  assert.ok(status.expiresAt&&Date.parse(status.expiresAt)>Date.now());
  const serialized=JSON.stringify(status);
  for(const secret of [ACCESS_TOKEN,'refresh-token-value','oaiapp_issued'])assert.ok(!serialized.includes(secret),`status must not carry ${secret}`);
  assert.deepEqual(pi.calls,[['checkAuth',PI_OPENAI_PROVIDER]]);
});

test('an identity-only grant is not reported as plan usage',async()=>{
  resetAgentDir();
  const pi=fakePi({scopes:['openid','profile','email','offline_access']});
  const status=await piOpenAIStatus({agentDir,cwd:agentDir,module:pi.module});
  assert.equal(status.authorized,true);
  assert.equal(status.subscription,false,'a signed-in session without chatgpt.tokens.use.direct cannot spend the plan');
});

test('a plain API key is reported as an API key, not as a ChatGPT authorization',async()=>{
  resetAgentDir();
  const pi=fakePi({type:'api_key'});
  const status=await piOpenAIStatus({agentDir,cwd:agentDir,module:pi.module});
  assert.equal(status.authorized,true);
  assert.equal(status.authType,'api_key');
  assert.equal(status.subscription,false);
  assert.equal(status.expiresAt,null);
});

// --- live catalog ---------------------------------------------------------

test('the catalog comes from the account, keeps only listed entries and preserves order',async()=>{
  resetAgentDir();
  const pi=fakePi();
  const requests=[];
  const fetcher=async(url,init)=>{
    requests.push({url:String(url),authorization:init?.headers?.authorization});
    return catalogResponse([
      {slug:'gpt-6.2-sol',display_name:'GPT-6.2 Sol',visibility:'list'},
      {slug:'internal-experiment',display_name:'Internal',visibility:'hidden'},
      {slug:'gpt-5.4',display_name:'GPT-5.4',visibility:'list'},
      {slug:'',display_name:'nameless',visibility:'list'},
    ]);
  };
  const catalog=await piOpenAICatalog({agentDir,cwd:agentDir,module:pi.module,fetch:fetcher});
  assert.deepEqual(catalog.models,[
    {slug:'gpt-6.2-sol',displayName:'GPT-6.2 Sol',metadataSource:'pi-catalog'},
    {slug:'gpt-5.4',displayName:'GPT-5.4',metadataSource:'pi-catalog'},
  ]);
  assert.deepEqual(requests,[{url:'https://api.openai.com/v1/models',authorization:`Bearer ${ACCESS_TOKEN}`}]);
  assert.ok(pi.calls.some(([name])=>name==='getAuth'),'the token comes from Pi\'s resolved auth, so expiry is refreshed first');
});

test('a model Pi has no metadata for is flagged instead of borrowing a sibling\'s numbers',async()=>{
  resetAgentDir();
  const pi=fakePi();
  const catalog=await piOpenAICatalog({
    agentDir,cwd:agentDir,module:pi.module,
    fetch:async()=>catalogResponse([{slug:'gpt-7-unknown',display_name:'GPT-7',visibility:'list'}]),
  });
  assert.deepEqual(catalog.models,[{slug:'gpt-7-unknown',displayName:'GPT-7',metadataSource:'defaults'}]);
});

test('a catalog response without listed models is an error, not an empty picker',async()=>{
  resetAgentDir();
  const pi=fakePi();
  await assert.rejects(piOpenAICatalog({agentDir,cwd:agentDir,module:pi.module,fetch:async()=>catalogResponse([{slug:'x',visibility:'hidden'}])}),/没有可列出的模型/);
  await assert.rejects(piOpenAICatalog({agentDir,cwd:agentDir,module:pi.module,fetch:async()=>new Response('{"data":[]}',{status:200})}),/缺少 models 数组/);
  await assert.rejects(piOpenAICatalog({agentDir,cwd:agentDir,module:pi.module,fetch:async()=>new Response('{"error":"unauthorized"}',{status:401})}),/HTTP 401/);
});

// --- declaration the picker reads ----------------------------------------

test('declaring the provider writes the live models with no API key and keeps built-in metadata',async()=>{
  resetAgentDir();
  const pi=fakePi();
  const catalog=await declarePiOpenAIModels({
    agentDir,cwd:agentDir,module:pi.module,
    fetch:async()=>catalogResponse([
      {slug:'gpt-6.2-sol',display_name:'GPT-6.2 Sol',visibility:'list'},
      {slug:'gpt-7-unknown',display_name:'GPT-7',visibility:'list'},
    ]),
  });
  assert.deepEqual(catalog.models.map(model=>model.slug),['gpt-6.2-sol','gpt-7-unknown']);
  const provider=modelsJson().providers.openai;
  assert.equal(provider.api,'openai-responses','inference runs through the Pi Responses adapter');
  assert.equal(provider.baseUrl,'https://api.openai.com/v1');
  assert.equal(provider.apiKey,undefined,'an OAuth provider must not carry a key models.json would report as one');
  assert.deepEqual(provider.models[0],{id:'gpt-6.2-sol',name:'GPT-6.2 Sol',contextWindow:400000,maxTokens:128000,reasoning:true,input:['text','image']});
  assert.deepEqual(provider.models[1],{id:'gpt-7-unknown',name:'GPT-7',reasoning:false,input:['text']},'an unknown slug keeps Pi defaults rather than invented numbers');
  assert.equal(provider.models[1].contextWindow,undefined,'no context window is invented for an unknown slug');
  assert.equal(provider.models[1].maxTokens,undefined);
  const listed=(await piProviderStore().list()).find(entry=>entry.id==='openai');
  assert.equal(listed.authMode,'credential-store');
  assert.equal(listed.usesCredential,false);
});

test('re-declaring after a sign-out clears the declaration it depended on',async()=>{
  resetAgentDir();
  const pi=fakePi();
  await declarePiOpenAIModels({
    agentDir,cwd:agentDir,module:pi.module,
    fetch:async()=>catalogResponse([{slug:'gpt-6.2-sol',display_name:'GPT-6.2 Sol',visibility:'list'}]),
  });
  const status=await piOpenAIStatus({agentDir,cwd:agentDir,module:pi.module});
  assert.equal(status.declared,true);
  const after=await signOutPiOpenAI({agentDir,cwd:agentDir,module:pi.module});
  assert.equal(after.authorized,false);
  assert.equal(after.declared,false);
  assert.equal(fs.existsSync(modelsFile()),true);
  assert.equal(modelsJson().providers.openai,undefined,'a stale declaration would offer models that fail on first use');
});

test('signing out leaves an API-key configuration alone',async()=>{
  resetAgentDir();
  const pi=fakePi();
  await piProviderStore().save('openai',{
    name:'OpenAI',baseUrl:'https://api.openai.com/v1',api:'openai-responses',apiKey:'sk-literal-key',
    models:[{id:'gpt-5.4'}],
  });
  await signOutPiOpenAI({agentDir,cwd:agentDir,module:pi.module});
  const provider=modelsJson().providers.openai;
  assert.equal(provider.apiKey,'sk-literal-key','signing out of ChatGPT must not delete somebody else\'s API key');
});

test('switching one provider between a stored credential and an API key keeps the key the caller supplies',async()=>{
  resetAgentDir();
  const pi=fakePi();
  await declarePiOpenAIModels({
    agentDir,cwd:agentDir,module:pi.module,
    fetch:async()=>catalogResponse([{slug:'gpt-6.2-sol',display_name:'GPT-6.2 Sol',visibility:'list'}]),
  });
  assert.equal(modelsJson().providers.openai.apiKey,undefined);
  // A client that supplies a literal key is switching to API-key auth.
  await piProviderStore().save('openai',{baseUrl:'https://api.openai.com/v1',api:'openai-responses',apiKey:'sk-literal-key',models:[{id:'gpt-6.2-sol'}]});
  assert.equal(modelsJson().providers.openai.apiKey,'sk-literal-key');
  assert.equal((await piProviderStore().list()).find(entry=>entry.id==='openai').authMode,'api-key');
  // And back: an explicit credential-store save must remove that key again.
  await piProviderStore().save('openai',{baseUrl:'https://api.openai.com/v1',api:'openai-responses',authMode:'credential-store',models:[{id:'gpt-6.2-sol'}]});
  assert.equal(modelsJson().providers.openai.apiKey,undefined,'a stale key would make the console ask for one the user does not have');
  assert.equal((await piProviderStore().list()).find(entry=>entry.id==='openai').authMode,'credential-store');
});

// --- sign-in interaction contract ----------------------------------------

// The interaction callbacks are what Pi's flow needs from its host. Rejecting
// the pending prompt when Pi aborts it is what lets Pi reach its own cleanup;
// ignoring it left the loopback callback server listening after a cancel.
const AUTHORIZATION_URL='https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client';
function fakeLoginPi({authorizationUrl=AUTHORIZATION_URL}={}){
  return fakePi({
    authorized:false,
    login:async({interaction})=>{
      interaction.notify({type:'auth_url',url:authorizationUrl,instructions:'在浏览器完成登录'});
      // Pi races this prompt against its callback server and aborts it when the
      // callback wins or the user cancels. The flow must settle on abort: Pi's
      // own cleanup lives after this await.
      const controller=new AbortController();
      const prompt=interaction.prompt({type:'manual_code',message:'paste',signal:controller.signal});
      interaction.signal.addEventListener('abort',()=>controller.abort(interaction.signal.reason),{once:true});
      await prompt;
      throw Error('unexpected manual completion');
    },
  });
}

test('starting a sign-in returns the official authorization request and its state',async()=>{
  const pi=fakeLoginPi();
  assert.equal((await piOpenAIStatus({agentDir,cwd:agentDir,module:pi.module})).authorized,false);
  const signIn=await beginPiOpenAISignIn({agentDir,cwd:agentDir,module:pi.module,agentName:'Dot'});
  const url=new URL(signIn.authorizationUrl);
  assert.equal(url.origin+url.pathname,'https://auth.openai.com/api/accounts/authorize');
  assert.deepEqual(pi.calls,[['checkAuth',PI_OPENAI_PROVIDER]],'status is read through Pi, not guessed');
  assert.equal(signIn.instructions,'在浏览器完成登录');
  signIn.cancel();
  await assert.rejects(signIn.result,/已取消 OpenAI 授权/);
});

test('the sign-in passes Pi its host id and app name, not a fabricated identity',async()=>{
  const seen=[];
  const pi=fakePi({authorized:false,login:async({options,interaction})=>{
    seen.push({deviceId:options?.getDeviceId?.(),agentName:options?.agentName});
    interaction.notify({type:'auth_url',url:AUTHORIZATION_URL});
    // Stay pending until the host settles the flow, like Pi's callback wait.
    await new Promise((_,reject)=>interaction.signal.addEventListener('abort',()=>reject(interaction.signal.reason),{once:true}));
  }});
  const signIn=await beginPiOpenAISignIn({agentDir,cwd:agentDir,module:pi.module,agentName:'Dot'});
  assert.deepEqual(seen,[{deviceId:DEVICE_ID,agentName:'Dot'}]);
  signIn.cancel();
  await assert.rejects(signIn.result,/已取消/);
});

test('a second attempt is refused while one is pending, and is possible again after it ends',async()=>{
  const pi=fakeLoginPi();
  const first=await beginPiOpenAISignIn({agentDir,cwd:agentDir,module:pi.module});
  await assert.rejects(beginPiOpenAISignIn({agentDir,cwd:agentDir,module:pi.module}),/已有一个 OpenAI 授权请求在进行中/);
  first.cancel();
  await assert.rejects(first.result,/已取消/);
  const second=await beginPiOpenAISignIn({agentDir,cwd:agentDir,module:pi.module});
  assert.match(second.authorizationUrl,/client_id=dynamic_agent_client/);
  second.cancel();
  await assert.rejects(second.result,/已取消/);
});

test('an empty pasted callback is refused before it reaches Pi',async()=>{
  const pi=fakeLoginPi();
  const signIn=await beginPiOpenAISignIn({agentDir,cwd:agentDir,module:pi.module});
  assert.throws(()=>signIn.submitCallback('   '),/请粘贴浏览器最终的跳转地址/);
  signIn.cancel();
  await assert.rejects(signIn.result,/已取消/);
});

// --- HTTP surface ---------------------------------------------------------
//
// The routes are what the gateway actually exposes. They are registered here on
// a real Fastify instance and exercised with inject(), with the account service
// injected so no credential or network call is involved.

const AUTHORIZED_STATUS={provider:'openai',authorized:true,authType:'oauth',subscription:true,scopes:['chatgpt.tokens.use.direct'],expiresAt:'2026-12-09T23:00:00.000Z',agentHostId:'urn:uuid:x',declared:false};

// A sign-in that stays pending until the test completes it, like the real flow:
// the attempt must survive until the callback or a cancel settles it.
function controllableSignIn({outcome='resolve'}={}){
  const submits=[],cancels=[];
  let settle;
  const result=new Promise((resolve,reject)=>{settle=(value,error)=>error?reject(error):resolve(value);});
  void result.catch(()=>{});
  return {
    submits,cancels,
    signIn:async()=>({
      authorizationUrl:'https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client&state=s',
      instructions:'在浏览器完成登录',
      result,
      submitCallback(url){submits.push(url);if(outcome==='resolve')settle(AUTHORIZED_STATUS);else settle(undefined,Error('OAuth state mismatch'));},
      cancel(){cancels.push(true);},
    }),
  };
}

async function routeApp(overrides={}){
  const {default:Fastify}=await import('fastify');
  const app=Fastify();
  const seen={local:[],signIn:[],declare:0,signOut:0};
  const pending=overrides.signIn?undefined:controllableSignIn();
  const status=overrides.status??(async()=>({provider:'openai',authorized:false,authType:null,subscription:false,scopes:[],expiresAt:null,agentHostId:'urn:uuid:0f8fad5b-d9cb-469f-a165-70867728950e',declared:false}));
  const registered=registerPiOpenAIAccountRoutes(app,{
    // Mirrors the gateway's boundary: a public-proxy or non-loopback caller is
    // refused, and only that refusal is simulated here.
    assertLocal:request=>{seen.local.push(request.url);if(request.headers['x-forwarded-for'])throw Error('跨 Harness 子任务仅允许本机 MCP 调用');},
    status,
    signIn:overrides.signIn??(async(input)=>{seen.signIn.push(input);return pending.signIn();}),
    declareModels:overrides.declareModels??(async()=>{seen.declare++;return {models:[{slug:'gpt-6.2-sol',displayName:'GPT-6.2 Sol',metadataSource:'pi-catalog'}]};}),
    signOut:overrides.signOut??(async()=>{seen.signOut++;return {provider:'openai',authorized:false,authType:null,subscription:false,scopes:[],expiresAt:null,agentHostId:'urn:uuid:x',declared:false};}),
  });
  // index.ts maps a plain Error to 400; repeat only that mapping here.
  app.setErrorHandler((error,request,reply)=>reply.code(400).send({error:error.message}));
  return {app,seen,registered,pending};
}

test('the account routes are registered on the documented paths',async()=>{
  const {app,registered}=await routeApp();
  assert.deepEqual(registered.paths,[
    'GET /api/pi/openai/status',
    'POST /api/pi/openai/sign-in',
    'POST /api/pi/openai/sign-in/callback',
    'POST /api/pi/openai/sign-in/cancel',
    'POST /api/pi/openai/models/refresh',
    'POST /api/pi/openai/sign-out',
  ]);
  const status=await app.inject({method:'GET',url:'/api/pi/openai/status'});
  assert.equal(status.statusCode,200);
  assert.equal(status.json().status.authorized,false);
  await app.close();
});

test('every account route is behind the local-only assertion',async()=>{
  const {app,seen,registered}=await routeApp();
  for(const path of registered.paths){
    const [method,url]=path.split(' ');
    const response=await app.inject({method,url,headers:{'x-forwarded-for':'203.0.113.7'},payload:method==='POST'?{url:'http://127.0.0.1:1455/auth/callback'}:undefined});
    assert.equal(response.statusCode,400,`${path} must refuse a proxied caller`);
    assert.match(response.json().error,/仅允许本机/);
  }
  assert.equal(seen.local.length,registered.paths.length,'the boundary runs before any handler work');
  assert.equal(seen.declare+seen.signOut+seen.signIn.length,0,'a refused caller must reach no account operation');
  await app.close();
});

test('a status response carries the grant shape and no credential',async()=>{
  const {app}=await routeApp();
  const response=await app.inject({method:'GET',url:'/api/pi/openai/status'});
  const body=response.body;
  for(const secret of ['access','refresh','Bearer','sk-'])assert.ok(!body.includes(secret),`status must not contain ${secret}`);
  await app.close();
});

test('sign-in returns the authorization URL, defaults no agent name, and reports state',async()=>{
  const {app,seen}=await routeApp();
  const created=await app.inject({method:'POST',url:'/api/pi/openai/sign-in',payload:{agentName:'Dot'}});
  assert.equal(created.statusCode,200);
  const body=created.json();
  assert.match(body.authorizationUrl,/^https:\/\/auth\.openai\.com\/api\/accounts\/authorize\?/);
  assert.equal(body.instructions,'在浏览器完成登录');
  assert.equal(body.status.authorized,false);
  assert.deepEqual(seen.signIn,[{agentName:'Dot'}]);
  await app.close();
});

test('a sign-in request body is validated instead of forwarded',async()=>{
  const {app,seen}=await routeApp();
  const tooLong=await app.inject({method:'POST',url:'/api/pi/openai/sign-in',payload:{agentName:'x'.repeat(61)}});
  assert.equal(tooLong.statusCode,400);
  assert.equal(seen.signIn.length,0,'an invalid body must not start a flow');
  const ok=await app.inject({method:'POST',url:'/api/pi/openai/sign-in'});
  assert.equal(ok.statusCode,200);
  assert.deepEqual(seen.signIn,[{}],'no agent name is invented when the caller omits it');
  await app.close();
});

test('a callback without a pending attempt is refused instead of silently accepted',async()=>{
  const {app}=await routeApp();
  const response=await app.inject({method:'POST',url:'/api/pi/openai/sign-in/callback',payload:{url:'http://127.0.0.1:1455/auth/callback?code=a&state=s&client_id=c'}});
  assert.equal(response.statusCode,400);
  assert.match(response.json().error,/没有正在进行的 OpenAI 授权请求/);
  await app.close();
});

test('a completed callback reports the state Pi stored and frees the attempt',async()=>{
  const {app,pending}=await routeApp();
  assert.equal((await app.inject({method:'POST',url:'/api/pi/openai/sign-in'})).statusCode,200);
  const done=await app.inject({method:'POST',url:'/api/pi/openai/sign-in/callback',payload:{url:'http://127.0.0.1:1455/auth/callback?code=a&state=s&client_id=c'}});
  assert.equal(done.statusCode,200);
  assert.equal(done.json().status.authorized,true);
  assert.deepEqual(pending.submits,['http://127.0.0.1:1455/auth/callback?code=a&state=s&client_id=c']);
  // The slot is free again, so the next sign-in is not refused.
  assert.equal((await app.inject({method:'POST',url:'/api/pi/openai/sign-in'})).statusCode,200);
  await app.close();
});

test('a second sign-in while one is pending is refused at the route too',async()=>{
  const {app}=await routeApp();
  assert.equal((await app.inject({method:'POST',url:'/api/pi/openai/sign-in'})).statusCode,200);
  const second=await app.inject({method:'POST',url:'/api/pi/openai/sign-in'});
  assert.equal(second.statusCode,400);
  assert.match(second.json().error,/已有一个 OpenAI 授权请求在进行中/);
  // Cancelling frees it, and cancel is idempotent.
  assert.equal((await app.inject({method:'POST',url:'/api/pi/openai/sign-in/cancel'})).statusCode,200);
  assert.equal((await app.inject({method:'POST',url:'/api/pi/openai/sign-in'})).statusCode,200);
  await app.close();
});

test('a rejected callback surfaces why and does not leave the attempt pinned',async()=>{
  const failed=pendingFailure();
  const {app}=await routeApp({signIn:failed.signIn});
  await app.inject({method:'POST',url:'/api/pi/openai/sign-in'});
  const response=await app.inject({method:'POST',url:'/api/pi/openai/sign-in/callback',payload:{url:'http://127.0.0.1:1455/auth/callback?code=a&state=wrong&client_id=c'}});
  assert.equal(response.statusCode,400);
  assert.match(response.json().error,/OpenAI 授权未完成：OAuth state mismatch/);
  assert.equal((await app.inject({method:'POST',url:'/api/pi/openai/sign-in'})).statusCode,200,'a failed attempt must not block the next one');
  await app.close();
});

function pendingFailure(){return controllableSignIn({outcome:'reject'});}

test('cancel is idempotent and refresh/sign-out reach their operations once',async()=>{
  const {app,seen}=await routeApp();
  const first=await app.inject({method:'POST',url:'/api/pi/openai/sign-in/cancel'});
  const second=await app.inject({method:'POST',url:'/api/pi/openai/sign-in/cancel'});
  assert.equal(first.statusCode,200);assert.equal(second.statusCode,200);
  assert.equal(first.json().status.authorized,false);
  const refreshed=await app.inject({method:'POST',url:'/api/pi/openai/models/refresh'});
  assert.equal(refreshed.statusCode,200);
  assert.deepEqual(refreshed.json().models,[{slug:'gpt-6.2-sol',displayName:'GPT-6.2 Sol',metadataSource:'pi-catalog'}]);
  const out=await app.inject({method:'POST',url:'/api/pi/openai/sign-out'});
  assert.equal(out.statusCode,200);
  assert.equal(out.json().status.authorized,false);
  assert.equal(seen.declare,1);assert.equal(seen.signOut,1);
  await app.close();
});

test('refresh reports the real refusal when the account is not authorized',async()=>{
  const {app}=await routeApp({declareModels:async()=>{throw Error('OpenAI 尚未通过 Sign in with ChatGPT 授权，无法读取该账号的模型目录');}});
  const response=await app.inject({method:'POST',url:'/api/pi/openai/models/refresh'});
  assert.equal(response.statusCode,400);
  assert.match(response.json().error,/尚未通过 Sign in with ChatGPT 授权/);
  await app.close();
});

// The route layer must also compose with the real service, not only with the
// injected doubles above: this machine has no OpenAI credential, so the answer
// is a real "unauthorized" read through Pi.
test('the status route reports this machine´s real Pi state',async()=>{
  const {default:Fastify}=await import('fastify');
  const app=Fastify();
  registerPiOpenAIAccountRoutes(app,{assertLocal:()=>{}});
  app.setErrorHandler((error,request,reply)=>reply.code(400).send({error:error.message}));
  const response=await app.inject({method:'GET',url:'/api/pi/openai/status'});
  assert.equal(response.statusCode,200);
  const status=response.json().status;
  assert.equal(status.provider,'openai');
  assert.equal(typeof status.authorized,'boolean');
  assert.match(status.agentHostId,/^urn:uuid:[0-9a-f-]{36}$/);
  // Whatever this machine has, no token may appear in the answer.
  for(const secret of ['access_token','refresh_token','"access"','"refresh"'])assert.ok(!response.body.includes(secret));
  const refresh=await app.inject({method:'POST',url:'/api/pi/openai/models/refresh'});
  if(!status.authorized){
    assert.equal(refresh.statusCode,400,'an unauthorized account must refuse a catalog write');
    assert.match(refresh.json().error,/尚未通过 Sign in with ChatGPT 授权/);
  }
  await app.close();
});
