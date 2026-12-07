import {modelListEndpoint} from './provider-models.mjs';

async function settings(profiles,input){
  const base=String(input.baseUrl||'').trim().replace(/\/+$/,'');
  const target=modelListEndpoint(base);
  const old=input.id?await profiles.resolvedProfile('claude',input.id):null;
  const typed=String(input.apiKey||'').trim();
  if(!typed&&old&&target!==modelListEndpoint(old.settings.env?.ANTHROPIC_BASE_URL||''))throw Error('服务地址已改变，请重新填写密钥');
  const credential=typed||old?.settings.env?.ANTHROPIC_AUTH_TOKEN||old?.settings.env?.ANTHROPIC_API_KEY;
  if(!credential||credential.length>32768||/[\r\n\0]/.test(credential))throw Error('请填写有效的认证密钥');
  const headers={accept:'application/json','anthropic-version':'2023-06-01',...(input.authType==='apiKey'?{'x-api-key':credential}:{authorization:'Bearer '+credential})};
  return {target,headers};
}
async function bodyText(response,max){
  if(!response.ok)throw Error(`供应商请求失败：HTTP ${response.status}`);
  if(!response.body)throw Error('供应商未返回内容');
  const chunks=[];let size=0;
  for await(const chunk of response.body){size+=chunk.length;if(size>max){await response.body.cancel().catch(()=>{});throw Error('供应商返回内容过大');}chunks.push(chunk);}
  return Buffer.concat(chunks).toString('utf8');
}
export async function claudeProfileModels(profiles,input,fetchImpl=fetch){
  const {target,headers}=await settings(profiles,input);
  const response=await fetchImpl(target,{headers,redirect:'error',signal:AbortSignal.timeout(15000)});
  let data;try{data=JSON.parse(await bodyText(response,2*1024*1024));}catch(e){if(e instanceof SyntaxError)throw Error('供应商返回的模型列表不是 JSON');throw e;}
  const items=Array.isArray(data?.data)?data.data:Array.isArray(data?.models)?data.models:null;
  if(!items)throw Error('供应商未返回模型列表');
  const models=[...new Set(items.map(x=>typeof x==='string'?x:x?.id||x?.model).filter(x=>typeof x==='string'&&x.length<=256&&x.trim()===x&&!/[\r\n\0]/.test(x)))].slice(0,500);
  return {models,total:items.length,truncated:items.length>500};
}
export async function claudeProfileSpeed(profiles,input,fetchImpl=fetch){
  const {target,headers}=await settings(profiles,input),model=String(input.model||'').trim();
  if(!model||model.length>256||/[\r\n\0]/.test(model))throw Error('请选择或填写要测速的模型');
  const started=performance.now(),response=await fetchImpl(target.replace(/\/models$/,'/messages'),{method:'POST',headers:{...headers,accept:'text/event-stream','content-type':'application/json'},body:JSON.stringify({model,max_tokens:64,stream:true,messages:[{role:'user',content:'用一小段话描述春天。'}]}),redirect:'error',signal:AbortSignal.timeout(25000)});
  if(!response.ok)throw Error(`测速请求失败：HTTP ${response.status}`);
  if(!response.body)throw Error('测速没有返回内容');
  let pending='',first=null,outputTokens=null,bytes=0,hasText=false,error=null;const decoder=new TextDecoder();
  const consume=line=>{if(!line.startsWith('data:'))return;const data=line.slice(5).trim();if(!data||data==='[DONE]')return;let event;try{event=JSON.parse(data);}catch{return;}if(event.type==='error'){error='供应商返回测速错误';return;}const text=event.delta?.text||event.content_block?.text;if(typeof text==='string'&&text){hasText=true;if(first===null)first=performance.now();}const usage=event.usage||event.message?.usage;if(Number.isFinite(usage?.output_tokens))outputTokens=usage.output_tokens;};
  for await(const chunk of response.body){bytes+=chunk.length;if(bytes>1024*1024)throw Error('测速响应过大');pending+=decoder.decode(chunk,{stream:true});let pos;while((pos=pending.indexOf('\n'))>=0){consume(pending.slice(0,pos).replace(/\r$/,''));pending=pending.slice(pos+1);}}
  pending+=decoder.decode();if(pending)consume(pending);if(error)throw Error(error);if(!hasText)throw Error('测速未收到模型文本，请检查模型和接口兼容性');
  const end=performance.now(),elapsedMs=Math.round(end-started),firstTextMs=Math.round(first-started),generationMs=end-first;
  return {model,elapsedMs,firstTextMs,outputTokens,tokensPerSecond:outputTokens!==null&&generationMs>0?Math.round(outputTokens*10000/generationMs)/10:null};
}
