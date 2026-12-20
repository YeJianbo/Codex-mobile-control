import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {statSync} from 'node:fs';

// Pi provider/model configuration is a plain file at ~/.pi/agent/models.json.
// This service is the single writer for it, so the web console and Android
// manage the same configuration Pi itself reads at process start.
//
// Secrets never land in that file. Pi's models.json accepts `$ENV_VAR`
// references, so a new provider stores `$PI_<NAME>_API_KEY` and the literal key
// is written to the same credential store DSH already uses. That keeps one
// secret location for the whole gateway instead of a second copy in Pi's config.

export type PiApiProtocol='openai-completions'|'openai-responses'|'anthropic-messages'|'google-generative-ai'|'mistral-conversations';

export interface PiModelInput{
  id:string;
  name?:string;
  contextWindow?:number;
  maxTokens?:number;
  reasoning?:boolean;
  input?:('text'|'image')[];
  /** Pi thinking level → provider value map; null marks an unsupported level. */
  thinkingLevelMap?:Record<string,string|null>;
}

export interface PiProviderInput{
  name?:string;
  baseUrl:string;
  api:PiApiProtocol|string;
  /** A literal key to store, or undefined to leave the existing credential alone. */
  apiKey?:string;
  /**
   * Where Pi resolves this provider's credential.
   *
   * 'api-key' (default) writes `apiKey` into models.json: a literal, or a
   * `$ENV_VAR` reference to the gateway credential store.
   *
   * 'credential-store' writes no apiKey at all, which is what an official
   * OAuth authorization needs: Pi then takes the credential from its own
   * auth.json (where `pi` stores Sign in with ChatGPT tokens and refresh
   * rotates them). Writing a placeholder key here would make the console ask
   * for an API key the user does not have and would shadow nothing — Pi's
   * stored credential still wins — but it would misreport the auth method.
   */
  authMode?:PiProviderAuthMode;
  /**
   * OpenAI/Anthropic wire quirks. Many OpenAI-compatible endpoints need these:
   * a DeepSeek-style endpoint rejects the developer role and expects
   * max_tokens instead of max_completion_tokens, and returns an empty reply
   * when the thinking format is not declared.
   */
  compat?:Record<string,unknown>;
  models:PiModelInput[];
}

export type PiProviderAuthMode='api-key'|'credential-store';

export interface PiProviderView{
  id:string;
  name:string;
  baseUrl:string;
  api:string;
  /** 'credential-store' means models.json carries no key and Pi uses auth.json. */
  authMode:PiProviderAuthMode;
  /** True when the config references an environment variable instead of a literal. */
  usesCredential:boolean;
  /** The variable name, when the provider references one. */
  credentialRef?:string;
  compat?:Record<string,unknown>;
  models:PiModelInput[];
}

const API_PROTOCOLS=new Set<string>([
  'openai-completions','openai-responses','azure-openai-responses','openai-codex-responses',
  'anthropic-messages','google-generative-ai','google-vertex','mistral-conversations',
  'bedrock-converse-stream','pi-messages',
]);

function piHome(){return process.env.PI_CODING_AGENT_DIR||path.join(os.homedir(),'.pi','agent');}
function configFile(){return path.join(piHome(),'models.json');}
export function piConfigStamp(){
  const file=configFile();
  try{const stat=statSync(file);return `${file}:${stat.mtimeMs}:${stat.size}`;}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return file+':missing';throw error;}
}
// Thinking defaults also come from the global and project Pi settings.
// Keep this separate from the RPC pool key: editing a UI preference must
// not evict the executor of a running turn.
export function piPickerStamp(){
  const stamps=[piConfigStamp()];
  for(const file of [path.join(piHome(),'settings.json'),path.resolve('.pi','settings.json')]){
    const s=statSync(file,{throwIfNoEntry:false});
    stamps.push(s?`${file}:${s.mtimeMs}:${s.size}`:'-');
  }
  return stamps.join('|');
}

// Provider ids become part of a model string (pi::<provider>/<model>) and a
// credential variable name, so keep them to a safe character set.
function assertProviderId(id:string){
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id))throw Error('供应商标识只能包含字母、数字、点、下划线和短横线，且不能为空');
  return id;
}
function credentialVar(id:string){
  return `PI_${id.replace(/[^A-Za-z0-9]/g,'_').toUpperCase()}_API_KEY`;
}

async function readConfig():Promise<any>{
  try{
    const parsed=JSON.parse(await fs.readFile(configFile(),'utf8'));
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error('Pi 模型配置格式无效');
    parsed.providers=parsed.providers&&typeof parsed.providers==='object'?parsed.providers:{};
    return parsed;
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return {providers:{}};
    throw error;
  }
}

// Write through a temp file and rename: Pi reads this file at process start, and
// a half-written config would break every Pi conversation until it was fixed.
async function writeConfig(config:any){
  const file=configFile();
  await fs.mkdir(path.dirname(file),{recursive:true});
  const temp=`${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp,JSON.stringify(config,null,2)+'\n','utf8');
  await fs.rename(temp,file);
}

// Endpoints whose OpenAI-compatible surface is not fully standard. Without
// these the model accepts the request and answers with nothing, which is far
// harder to diagnose than a hard error.
const compatPresets:{match:RegExp;label:string;compat:Record<string,unknown>}[]=[
  {
    match:/chat\.ecnu\.edu\.cn/i,
    label:'ECNU（DeepSeek 风格）',
    compat:{supportsDeveloperRole:false,maxTokensField:'max_tokens',thinkingFormat:'deepseek'},
  },
  {
    match:/api\.deepseek\.com/i,
    label:'DeepSeek 官方',
    compat:{supportsDeveloperRole:false,maxTokensField:'max_tokens',thinkingFormat:'deepseek'},
  },
];

export function piCompatPreset(baseUrl:string){
  const preset=compatPresets.find(item=>item.match.test(baseUrl));
  return preset?{label:preset.label,compat:preset.compat}:undefined;
}

function normalizeModel(model:PiModelInput):PiModelInput{
  const id=String(model?.id??'').trim();
  if(!id)throw Error('模型 id 不能为空');
  if(!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(id))throw Error(`模型 id 含不支持的字符：${id}`);
  const contextWindow=Number(model.contextWindow);
  const maxTokens=Number(model.maxTokens);
  const thinkingLevelMap=model.thinkingLevelMap&&typeof model.thinkingLevelMap==='object'
    ?Object.fromEntries(Object.entries(model.thinkingLevelMap).filter(([,value])=>value===null||typeof value==='string'))
    :undefined;
  return {
    id,
    name:String(model.name??'').trim()||id,
    ...(Number.isFinite(contextWindow)&&contextWindow>0?{contextWindow:Math.floor(contextWindow)}:{}),
    ...(Number.isFinite(maxTokens)&&maxTokens>0?{maxTokens:Math.floor(maxTokens)}:{}),
    reasoning:model.reasoning===true,
    input:Array.isArray(model.input)&&model.input.length?model.input.filter((value):value is 'text'|'image'=>value==='text'||value==='image'):['text'],
    ...(thinkingLevelMap&&Object.keys(thinkingLevelMap).length?{thinkingLevelMap}:{}),
  };
}

// Pi replaces a provider's whole model list when `models` is present, so every
// write sends the complete list rather than an incremental patch.
function toProviderEntry(input:PiProviderInput,previous:any,id:string){
  const baseUrl=String(input.baseUrl??'').trim();
  if(!/^https?:\/\//i.test(baseUrl))throw Error('接口地址必须以 http:// 或 https:// 开头');
  const api=String(input.api??'').trim();
  if(!API_PROTOCOLS.has(api))throw Error(`不支持的接口协议：${api}`);
  // Editors expose only common fields. Preserve native options such as the
  // thinking-level map when saving an existing model from either client.
  const models=(input.models??[]).map(model=>normalizeModel({...previous?.models?.find((entry:PiModelInput)=>entry.id===model.id),...model}));
  if(!models.length)throw Error('至少需要一个模型');
  const authMode=providerAuthMode(input,previous);
  // 'credential-store' must REMOVE the key rather than merely not rewrite it:
  // a provider id that was saved earlier with a key would otherwise keep
  // reporting "API key" after the user switched it to OAuth.
  const apiKey=authMode==='credential-store'
    ? undefined
    : typeof input.apiKey==='string'&&input.apiKey.trim()
      ? input.apiKey.trim()
      : previous?.apiKey??`$${credentialVar(id)}`;
  const compat=input.compat&&typeof input.compat==='object'&&Object.keys(input.compat).length
    ? input.compat
    // A new provider on a known non-standard endpoint gets its required wire
    // quirks automatically; otherwise it would save fine and then answer nothing.
    : previous?.compat??piCompatPreset(baseUrl)?.compat;
  const {apiKey:_previousKey,...preserved}=previous??{};
  return {
    ...preserved,
    ...(String(input.name??'').trim()?{name:String(input.name).trim()}:{}),
    baseUrl,
    api,
    ...(apiKey?{apiKey}:{}),
    ...(compat?{compat}:{}),
    models,
  };
}

// An unspecified authMode keeps whatever the stored entry already was, so a
// client that only edits models cannot silently drop a literal key — and a
// client that supplies a key is switching to an API key, not asking for its
// key to be discarded.
function providerAuthMode(input:PiProviderInput,previous:any):PiProviderAuthMode{
  if(input.authMode==='api-key'||input.authMode==='credential-store')return input.authMode;
  if(typeof input.apiKey==='string'&&input.apiKey.trim())return 'api-key';
  if(previous&&!(typeof previous.apiKey==='string'&&previous.apiKey))return 'credential-store';
  return 'api-key';
}

export function piProviderStore(){
  return {
    async list():Promise<PiProviderView[]>{
      const config=await readConfig();
      return Object.entries(config.providers as Record<string,any>).map(([id,provider])=>{
        const apiKey=typeof provider?.apiKey==='string'?provider.apiKey:'';
        const ref=/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(apiKey)?.[1];
        return {
          id,
          name:String(provider?.name??id),
          baseUrl:String(provider?.baseUrl??''),
          api:String(provider?.api??''),
          authMode:apiKey?'api-key':'credential-store',
          usesCredential:Boolean(ref),
          ...(ref?{credentialRef:ref}:{}),
          ...(provider?.compat&&typeof provider.compat==='object'?{compat:provider.compat}:{}),
          models:(Array.isArray(provider?.models)?provider.models:[]).map((model:any)=>({
            id:String(model?.id??''),
            name:String(model?.name??model?.id??''),
            ...(Number.isFinite(model?.contextWindow)?{contextWindow:model.contextWindow}:{}),
            ...(Number.isFinite(model?.maxTokens)?{maxTokens:model.maxTokens}:{}),
            reasoning:model?.reasoning===true,
            input:Array.isArray(model?.input)?model.input:['text'],
            ...(model?.thinkingLevelMap&&typeof model.thinkingLevelMap==='object'?{thinkingLevelMap:model.thinkingLevelMap}:{}),
          })),
        };
      });
    },

    /** Create or replace one provider. `id` is the provider key Pi exposes. */
    async save(id:string,input:PiProviderInput){
      assertProviderId(id);
      const config=await readConfig();
      const previous=config.providers[id];
      config.providers[id]=toProviderEntry(input,previous,id);
      await writeConfig(config);
      return this.list();
    },

    async remove(id:string){
      assertProviderId(id);
      const config=await readConfig();
      if(!config.providers[id])throw Error('供应商不存在');
      delete config.providers[id];
      await writeConfig(config);
      return this.list();
    },

    /** The credential variable a provider would use, for the UI to display. */
    credentialVar,

    /** Known compatibility profile for an endpoint, so the UI can show it. */
    preset(baseUrl:string){return piCompatPreset(baseUrl);},
  };
}
