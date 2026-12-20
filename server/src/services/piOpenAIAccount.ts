import os from 'node:os';
import path from 'node:path';
import {z} from 'zod';
import {piRpcModule} from './piRpc.js';
import {piProviderStore,type PiModelInput} from './piProviderStore.js';

// Official OpenAI access for Pi conversations.
//
// Three things look similar here and must stay apart:
//
//  1. Provider `openai` authorized through "Sign in with ChatGPT". This is the
//     public OAuth client flow OpenAI documents for open-source, locally hosted
//     apps (chatgpt.tokens.use.direct): dynamic client registration with
//     client_id=dynamic_agent_client, PKCE, a 127.0.0.1 loopback callback, and
//     inference against the public Responses API. Pi already implements it
//     (pi-ai auth/oauth/openai-chatgpt) and persists the credential in its own
//     ~/.pi/agent/auth.json, refreshing it under a lock. This module drives that
//     implementation instead of writing a second one, so there is one token
//     store, one refresh path, and no bespoke OAuth in the gateway.
//  2. Provider `openai` with a plain API key (models.json apiKey). Untouched
//     here; that path already works through piProviderStore.
//  3. Provider `openai-codex`: the Codex native harness protocol, whose
//     credential belongs to the Codex CLI. It is never read, copied, or reused.
//
// The model catalog is read live from the authorized account, because which
// slugs an account may use is account state, not a constant: a bundled Pi
// catalog is not evidence that a model is available to the signed-in plan.

/** Pi's built-in OpenAI provider: Responses API at https://api.openai.com/v1. */
export const PI_OPENAI_PROVIDER='openai';
/** Codex's native harness provider. Out of scope for this module by design. */
export const PI_OPENAI_CODEX_PROVIDER='openai-codex';
const OPENAI_BASE_URL='https://api.openai.com/v1';
const OPENAI_MODELS_URL=`${OPENAI_BASE_URL}/models`;
const OPENAI_PROVIDER_NAME='OpenAI（ChatGPT）';
/** Granted scope that makes the access token usable for ChatGPT plan inference. */
const DIRECT_PLAN_SCOPE='chatgpt.tokens.use.direct';
/** Pi returns the authorization URL from inside login(); wait briefly for it. */
const AUTH_URL_WAIT_MS=10_000;
/**
 * Ceiling for one sign-in attempt. A user who walks away without consenting or
 * cancelling would otherwise keep the loopback callback port open and block
 * every later attempt, since Pi's flow has no deadline of its own.
 */
const SIGN_IN_TIMEOUT_MS=10*60*1000;

export interface PiOpenAIAccountOptions{
  /** Pi agent directory; defaults to PI_CODING_AGENT_DIR or ~/.pi/agent. */
  agentDir?:string;
  /** Working directory Pi uses for project settings; defaults to process.cwd(). */
  cwd?:string;
  /** Resolved Pi module, for tests. Defaults to the native Pi installation. */
  module?:any;
  /** fetch implementation, for tests. */
  fetch?:typeof fetch;
}

export interface PiOpenAIStatus{
  provider:string;
  /** Pi resolves a credential for this provider right now. */
  authorized:boolean;
  /** How Pi authenticates: OAuth subscription token, plain API key, or nothing. */
  authType:'oauth'|'api_key'|null;
  /** True when the grant includes ChatGPT plan usage, not just identity. */
  subscription:boolean;
  scopes:string[];
  expiresAt:string|null;
  /** Value sent as ext_agent_host_id; stored by Pi's own settings store. */
  agentHostId:string;
  /** models.json declares this provider, which is when Dot can list its models. */
  declared:boolean;
}

export interface PiOpenAICatalogModel{
  slug:string;
  displayName:string;
  /** 'pi-catalog' means Pi's bundled metadata described this exact slug. */
  metadataSource:'pi-catalog'|'defaults';
}

export interface PiOpenAICatalog{
  models:PiOpenAICatalogModel[];
}

interface PiOpenAIEnvironment{module:any;agentDir:string;cwd:string;}

async function piOpenAIEnvironment(options:PiOpenAIAccountOptions):Promise<PiOpenAIEnvironment>{
  const module=options.module??(await piRpcModule()).module;
  return {
    module,
    agentDir:options.agentDir??process.env.PI_CODING_AGENT_DIR??path.join(os.homedir(),'.pi','agent'),
    cwd:options.cwd??process.cwd(),
  };
}

// A fresh runtime per call, on purpose: the alternative is a cached runtime
// whose credential snapshot goes stale the moment the user signs in or out
// with the Pi CLI, and silently reporting yesterday's authorization is worse
// than paying for a construction on these rare, human-paced calls.
async function modelRuntime(environment:PiOpenAIEnvironment):Promise<any>{
  const runtime=await environment.module.ModelRuntime.create({
    authPath:path.join(environment.agentDir,'auth.json'),
    modelsPath:path.join(environment.agentDir,'models.json'),
    allowModelNetwork:false,
    refreshOnCreate:false,
  });
  return runtime;
}

function storedCredential(environment:PiOpenAIEnvironment,providerId:string):any{
  try{return environment.module.readStoredCredential(providerId,path.join(environment.agentDir,'auth.json'));}
  catch{return undefined;}
}

function stringList(value:unknown):string[]{
  if(Array.isArray(value))return value.filter((entry):entry is string=>typeof entry==='string'&&entry.length>0);
  if(typeof value==='string')return value.split(/\s+/).filter(Boolean);
  return [];
}

async function declaredProviderIds():Promise<Set<string>>{
  const providers=await piProviderStore().list().catch(()=>[]);
  return new Set(providers.map(provider=>provider.id));
}

/**
 * Real authorization state, read from Pi's credential store. Tokens are never
 * returned: callers get the shape of the grant, not the secret.
 */
export async function piOpenAIStatus(options:PiOpenAIAccountOptions={}):Promise<PiOpenAIStatus>{
  const environment=await piOpenAIEnvironment(options);
  const runtime=await modelRuntime(environment);
  const check=await runtime.checkAuth(PI_OPENAI_PROVIDER).catch(()=>undefined);
  const credential=storedCredential(environment,PI_OPENAI_PROVIDER);
  const oauth=credential?.type==='oauth';
  const scopes=oauth?stringList(credential?.scopes):[];
  const settings=environment.module.SettingsManager.create(environment.cwd,environment.agentDir);
  const declared=await declaredProviderIds();
  return {
    provider:PI_OPENAI_PROVIDER,
    authorized:check!==undefined,
    authType:check?.type==='oauth'?'oauth':check?.type==='api_key'?'api_key':null,
    // A signed-in session without this scope can identify the user but cannot
    // spend the plan, so the two are reported separately.
    subscription:oauth&&scopes.includes(DIRECT_PLAN_SCOPE),
    scopes,
    expiresAt:oauth&&Number.isFinite(credential?.expires)?new Date(credential.expires).toISOString():null,
    agentHostId:`urn:uuid:${settings.getOrCreateDeviceId().toLowerCase()}`,
    declared:declared.has(PI_OPENAI_PROVIDER),
  };
}

export interface PiOpenAISignIn{
  /** The official authorization URL. The user must open it and consent. */
  authorizationUrl:string;
  instructions?:string;
  /** Resolves with real state after Pi stores the credential; rejects otherwise. */
  result:Promise<PiOpenAIStatus>;
  /**
   * Complete a sign-in whose loopback callback never reached this process
   * (a remote gateway, or a browser on another machine). Pass the full final
   * redirect URL; Pi validates its state and exchanges the code.
   */
  submitCallback(callbackUrl:string):void;
  cancel():void;
}

let activeSignIn:{cancel:()=>void}|undefined;

/**
 * Start Sign in with ChatGPT for provider `openai`, using Pi's own OAuth flow.
 *
 * The user's browser consent is a required step of the OAuth protocol: this
 * function only opens the flow and reports its real state. It never approves
 * anything on the user's behalf.
 */
export async function beginPiOpenAISignIn(
  options:PiOpenAIAccountOptions&{agentName?:string}={},
):Promise<PiOpenAISignIn>{
  if(activeSignIn)throw Error('已有一个 OpenAI 授权请求在进行中，请先在浏览器完成或取消它');
  const environment=await piOpenAIEnvironment(options);
  const runtime=await modelRuntime(environment);
  const settings=environment.module.SettingsManager.create(environment.cwd,environment.agentDir);
  const controller=new AbortController();
  let authorizationUrl:string|undefined,instructions:string|undefined;
  let settleManual:(value:string)=>void=()=>{};
  const manual=new Promise<string>(resolve=>{settleManual=resolve;});
  const interaction={
    signal:controller.signal,
    notify(event:any){
      if(event?.type==='auth_url'){
        authorizationUrl=String(event.url);
        instructions=typeof event.instructions==='string'?event.instructions:undefined;
      }
    },
    // Pi races this prompt against its loopback callback and aborts it when the
    // callback wins. Rejecting on prompt.signal is not optional: Pi's cleanup
    // (closing its callback server) lives in the login flow's finally block, so
    // a prompt that ignored the abort left port 1455 listening forever.
    prompt(prompt:any){
      const signal:AbortSignal|undefined=prompt?.signal;
      if(!signal)return manual;
      return new Promise<string>((resolve,reject)=>{
        const onAbort=()=>reject(signal.reason??Error('已取消 OpenAI 授权'));
        if(signal.aborted)return onAbort();
        signal.addEventListener('abort',onAbort,{once:true});
        void manual.then(value=>{signal.removeEventListener('abort',onAbort);resolve(value);});
      });
    },
  };
  const login:Promise<any>=runtime.login(PI_OPENAI_PROVIDER,'oauth',interaction,{
    getDeviceId:()=>settings.getOrCreateDeviceId(),
    ...(options.agentName?{agentName:options.agentName}:{}),
  });
  let failure:unknown;
  void login.catch(error=>{failure=error;});
  const startedAt=Date.now();
  while(!authorizationUrl){
    if(failure)throw failure instanceof Error?failure:Error('OpenAI 授权流程启动失败');
    if(Date.now()-startedAt>AUTH_URL_WAIT_MS)throw Error('Pi 没有返回 OpenAI 授权地址，请检查 Pi 安装是否完整');
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  const cancel=(reason:unknown=Error('已取消 OpenAI 授权'))=>{
    controller.abort(reason);
    if(activeSignIn?.cancel===cancel)activeSignIn=undefined;
  };
  activeSignIn={cancel};
  // unref'd so a pending attempt can never hold a gateway process open.
  const deadline=setTimeout(()=>cancel(Error('OpenAI 授权超时，请重新发起授权')),SIGN_IN_TIMEOUT_MS);
  deadline.unref?.();
  const result=login
    .then(()=>piOpenAIStatus(options))
    .finally(()=>{
      clearTimeout(deadline);
      if(activeSignIn?.cancel===cancel)activeSignIn=undefined;
    });
  // The caller may never await result (a user who closes the dialog), and an
  // unhandled rejection here would take the gateway process down.
  void result.catch(()=>{});
  return {
    authorizationUrl,
    ...(instructions?{instructions}:{}),
    result,
    submitCallback(callbackUrl:string){
      if(typeof callbackUrl!=='string'||!callbackUrl.trim())throw Error('请粘贴浏览器最终的跳转地址');
      settleManual(callbackUrl.trim());
    },
    cancel(){cancel();},
  };
}

/** Remove Pi's stored credential and the declaration that depended on it. */
export async function signOutPiOpenAI(options:PiOpenAIAccountOptions={}):Promise<PiOpenAIStatus>{
  const environment=await piOpenAIEnvironment(options);
  const runtime=await modelRuntime(environment);
  await runtime.logout(PI_OPENAI_PROVIDER);
  // Pi lists declared models whether or not a credential exists, so a
  // declaration left behind would offer models that fail on the first request.
  // A provider configured with an API key is somebody else's configuration.
  const declared=(await piProviderStore().list()).find(provider=>provider.id===PI_OPENAI_PROVIDER);
  if(declared?.authMode==='credential-store')await piProviderStore().remove(PI_OPENAI_PROVIDER).catch(()=>[]);
  return piOpenAIStatus(options);
}

/**
 * Model catalog of the authorized account, read live over the public Responses
 * API credential. Pi's bundled catalog cannot answer this: availability depends
 * on the signed-in plan and workspace.
 */
export async function piOpenAICatalog(options:PiOpenAIAccountOptions={}):Promise<PiOpenAICatalog>{
  const environment=await piOpenAIEnvironment(options);
  const runtime=await modelRuntime(environment);
  // A freshly created runtime does not populate the cached authorization snapshot.
  const currentAuth=await runtime.checkAuth(PI_OPENAI_PROVIDER);
  if(currentAuth?.type!=='oauth')throw Error('OpenAI 尚未通过 Sign in with ChatGPT 授权，无法读取该账号的模型目录');
  // getAuth refreshes an expired token under Pi's credential lock and persists
  // the rotated refresh token, so this stays correct across restarts.
  const auth=await runtime.getAuth(PI_OPENAI_PROVIDER);
  const token=auth?.auth?.apiKey;
  if(typeof token!=='string'||!token)throw Error('Pi 没有为 OpenAI 返回访问令牌');
  const send=options.fetch??fetch;
  const response=await send(OPENAI_MODELS_URL,{headers:{authorization:`Bearer ${token}`,accept:'application/json'}});
  const body=await response.text().catch(()=>'');
  if(!response.ok)throw Error(`OpenAI 模型目录读取失败（HTTP ${response.status}）${body?`：${body.slice(0,300)}`:''}`);
  let payload:any;
  try{payload=JSON.parse(body);}
  catch{throw Error('OpenAI 模型目录返回的不是 JSON');}
  // OpenAI documents this shape for the plan-usage flow: a models array where
  // visibility === "list" marks which entries a picker should show.
  if(!Array.isArray(payload?.models))throw Error('OpenAI 模型目录缺少 models 数组');
  const models:PiOpenAICatalogModel[]=[];
  for(const entry of payload.models){
    if(entry?.visibility!=='list')continue;
    const slug=typeof entry?.slug==='string'?entry.slug.trim():'';
    if(!slug)continue;
    const displayName=typeof entry?.display_name==='string'&&entry.display_name.trim()?entry.display_name.trim():slug;
    models.push({slug,displayName,metadataSource:runtime.getModel(PI_OPENAI_PROVIDER,slug)?'pi-catalog':'defaults'});
  }
  if(!models.length)throw Error('该账号的模型目录没有可列出的模型（请确认已授权 ChatGPT 方案用量）');
  return {models};
}

// Pi's bundled metadata is the only accurate source for context window, max
// output and thinking levels of a known slug. An unknown slug keeps Pi's own
// defaults rather than a copy of a sibling model's numbers, and is reported as
// such so the caller can show that it needs review.
function catalogModelInput(entry:PiOpenAICatalogModel,builtin:any):PiModelInput{
  const input:PiModelInput={id:entry.slug,name:entry.displayName};
  if(!builtin)return input;
  if(Number.isFinite(builtin.contextWindow))input.contextWindow=builtin.contextWindow;
  if(Number.isFinite(builtin.maxTokens))input.maxTokens=builtin.maxTokens;
  if(builtin.reasoning===true)input.reasoning=true;
  if(Array.isArray(builtin.input)&&builtin.input.length)input.input=builtin.input;
  if(builtin.thinkingLevelMap&&typeof builtin.thinkingLevelMap==='object')input.thinkingLevelMap=builtin.thinkingLevelMap;
  return input;
}

/**
 * Declare provider `openai` in Pi's models.json from the live account catalog.
 *
 * Dot lists `pi::<provider>/<model>` for the providers models.json declares, so
 * this is what makes the authorized models selectable. The entry carries no API
 * key: Pi takes the credential from the OAuth token it stored, and inference
 * runs through the same Responses adapter every other Pi provider uses.
 */
export async function declarePiOpenAIModels(options:PiOpenAIAccountOptions={}):Promise<PiOpenAICatalog>{
  const catalog=await piOpenAICatalog(options);
  const environment=await piOpenAIEnvironment(options);
  const runtime=await modelRuntime(environment);
  const models=catalog.models.map(entry=>catalogModelInput(entry,runtime.getModel(PI_OPENAI_PROVIDER,entry.slug)));
  await piProviderStore().save(PI_OPENAI_PROVIDER,{
    name:OPENAI_PROVIDER_NAME,
    baseUrl:OPENAI_BASE_URL,
    api:'openai-responses',
    authMode:'credential-store',
    models,
  });
  return catalog;
}

// ---------------------------------------------------------------------------
// HTTP surface
//
// These routes only start the official flow and report its real state; consent
// happens in the user's browser. None of them can widen access: the credential
// stays in Pi's store, no response carries a token, and every route is local
// only — the account decides which plan this machine may spend.

export interface PiOpenAIAccountRoutesDeps{
  /** The gateway's local-only assertion (index.ts passes assertCrossHarnessLocal). */
  assertLocal:(request:any)=>void;
  /** Overridable for tests; production uses the module's own functions. */
  status?:typeof piOpenAIStatus;
  signIn?:typeof beginPiOpenAISignIn;
  declareModels?:typeof declarePiOpenAIModels;
  signOut?:typeof signOutPiOpenAI;
}

export interface PiOpenAIAccountRoutes{
  /** Registered paths, in registration order. Lets a caller assert what it wired. */
  paths:string[];
}

/**
 * Register Dot's Pi OpenAI account routes on an app.
 *
 * Kept next to the Pi provider routes in index.ts: both manage the same
 * models.json/auth.json pair, and neither may be reachable through the public
 * proxy.
 */
export function registerPiOpenAIAccountRoutes(app:any,deps:PiOpenAIAccountRoutesDeps):PiOpenAIAccountRoutes{
  const status=deps.status??piOpenAIStatus;
  const signIn=deps.signIn??beginPiOpenAISignIn;
  const declareModels=deps.declareModels??declarePiOpenAIModels;
  const signOut=deps.signOut??signOutPiOpenAI;
  // One attempt at a time: Pi binds a fixed loopback callback port, so a second
  // concurrent flow would fail with EADDRINUSE. The handle also lets the
  // callback and cancel routes reach the attempt the sign-in route started.
  let attempt:PiOpenAISignIn|undefined;
  const release=(current:PiOpenAISignIn)=>{if(attempt===current)attempt=undefined;};
  const paths:string[]=[];
  const route=(method:'get'|'post',url:string,handler:(request:any)=>Promise<unknown>)=>{
    paths.push(`${method.toUpperCase()} ${url}`);
    app[method](url,async(request:any)=>{deps.assertLocal(request);return handler(request);});
  };

  route('get','/api/pi/openai/status',async()=>({status:await status()}));

  route('post','/api/pi/openai/sign-in',async request=>{
    const body=z.object({agentName:z.string().min(1).max(60).optional()}).parse(request.body??{});
    if(attempt)throw Error('已有一个 OpenAI 授权请求在进行中，请先在浏览器完成或取消它');
    const started=await signIn(body.agentName?{agentName:body.agentName}:{});
    attempt=started;
    // The browser may reach Pi's loopback callback without this process ever
    // hearing from the client again, so release the slot on either ending.
    void started.result.then(()=>release(started),()=>release(started));
    return {
      authorizationUrl:started.authorizationUrl,
      ...(started.instructions?{instructions:started.instructions}:{}),
      status:await status(),
    };
  });

  route('post','/api/pi/openai/sign-in/callback',async request=>{
    const body=z.object({url:z.string().min(1).max(8000)}).parse(request.body??{});
    const current=attempt;
    if(!current)throw Error('没有正在进行的 OpenAI 授权请求');
    current.submitCallback(body.url);
    try{
      return {status:await current.result};
    }catch(error){
      // Pi rejects a mismatched state, a foreign callback origin, or a refused
      // code exchange; report why instead of a generic failure.
      throw Error(`OpenAI 授权未完成：${error instanceof Error?error.message:String(error)}`);
    }finally{
      release(current);
    }
  });

  route('post','/api/pi/openai/sign-in/cancel',async()=>{
    // Idempotent: cancelling nothing is the state the caller wanted.
    attempt?.cancel();
    attempt=undefined;
    return {status:await status()};
  });

  route('post','/api/pi/openai/models/refresh',async()=>({
    status:await status(),
    models:(await declareModels()).models,
  }));

  route('post','/api/pi/openai/sign-out',async()=>{
    attempt?.cancel();
    attempt=undefined;
    return {status:await signOut()};
  });

  return {paths};
}
