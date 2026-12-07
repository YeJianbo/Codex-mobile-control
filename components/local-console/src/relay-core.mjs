import path from 'node:path';
import {zstdDecompressSync} from 'node:zlib';
import {officialRequestHeaders} from './passthrough.mjs';
import {activeAccount} from './usage.mjs';
import {filterRelayTools,functionRelayTools,restoreRelayTools} from './compatibility.mjs';
import {json} from './store.mjs';

export function endpoint(base){
  const url=new URL(base);
  const pathname=url.pathname.replace(/\/+$/,'').replace(/\/responses$/,'');
  url.pathname=(pathname.endsWith('/v1')?pathname:pathname+'/v1')+'/responses';
  return url.href;
}

export function decodeModelBody(raw,encoding){
  const value=String(encoding||'identity').trim().toLowerCase();
  if(value==='identity')return raw;
  if(value==='zstd')return zstdDecompressSync(raw,{maxOutputLength:64*1024*1024});
  throw new Error('不支持的请求压缩格式：'+value);
}

export function trimHistoricalImages(body){
  if(!Array.isArray(body.input))return 0;
  let latestUser=-1;
  for(let i=0;i<body.input.length;i++)if(body.input[i]?.type==='message'&&body.input[i].role==='user')latestUser=i;
  if(latestUser<0)return 0;
  let removed=0;
  function trim(value){
    if(Array.isArray(value))return value.map(trim);
    if(value&&typeof value==='object'){
      if(value.type==='input_image'||value.type==='image'){removed++;return {type:'input_text',text:'[历史图片已省略；沿用已有文字结论，需要视觉细节时再读取对应图片。]'};}
      return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,trim(item)]));
    }
    return value;
  }
  for(let i=0;i<latestUser;i++)body.input[i]=trim(body.input[i]);
  return removed;
}

export async function upstream(store,body,signal,{onRoute,rawBody,requestHeaders={},resource='responses',fetchImpl=fetch}={}){
  if(typeof body.model!=='string')throw new Error('缺少模型 ID');
  if(!['responses','responses/compact'].includes(resource))throw new Error('不支持的模型接口');
  const imagePolicy=json(path.join(store.dir,'image-context.json'),{threadIds:[]});
  const requestIds=['session-id','conversation-id','thread-id'].map(key=>requestHeaders[key]).filter(Boolean);
  if(imagePolicy.threadIds.some(id=>requestIds.includes(id))){
    const removed=trimHistoricalImages(body);
    if(removed){rawBody=undefined;console.log('Historical image filtering: '+JSON.stringify({threadId:requestIds.find(id=>imagePolicy.threadIds.includes(id)),removed,forwardedBytes:Buffer.byteLength(JSON.stringify(body))}));}
  }
  let url,headers=new Headers({'Content-Type':'application/json',Accept:body.stream?'text/event-stream':'application/json'});let payload={...body},outgoing;
  const route=store.resolveRoute(body.model);onRoute?.({...route,accountKey:route.provider?null:activeAccount(store)});
  if(route.provider){
    payload=filterRelayTools(payload,store.data.compatibility);
    const provider=route.provider,targets=(provider.endpoints?.length?provider.endpoints:[provider.baseUrl]).map(endpoint),allCredentials=await store.credentials(provider.id);
    const credentials=route.keyId?allCredentials.filter(item=>item.id===route.keyId):allCredentials;
    if(!credentials.length)throw new Error('中转尚未配置密钥');
    const session=requestIds.find(id=>typeof id==='string'&&id.trim()&&!/[\r\n]/.test(id));
    if(session){headers.set('session-id',session);headers.set('x-opencode-session',session);}
    payload.model=route.model;
    const opencode=targets.every(target=>new URL(target).hostname==='opencode.ai');
    const adapted=opencode?functionRelayTools(payload):null;
    if(adapted)payload=adapted.body;
    outgoing=JSON.stringify(payload);
    const attempts=Math.max(targets.length,credentials.length);let lastResponse=null,lastError=null;
    for(let i=0;i<attempts;i++){
      const target=targets[i%targets.length]+(resource==='responses/compact'?'/compact':'');
      const attemptHeaders=new Headers(headers);attemptHeaders.set('Authorization','Bearer '+credentials[i%credentials.length].key);
      try{
        const response=await fetchImpl(target,{method:'POST',headers:attemptHeaders,body:outgoing,redirect:'error',signal});
        if(response.status<500&&response.status!==429)return adapted?restoreRelayTools(response,adapted.names):response;
        lastResponse=response;
      }catch(error){lastError=error;}
    }
    if(lastResponse)return lastResponse;
    throw lastError||new Error('中转请求失败');
  }
  const auth=store.auth();
  url='https://chatgpt.com/backend-api/codex/'+resource;
  headers=officialRequestHeaders(requestHeaders);
  headers.set('Authorization','Bearer '+auth.tokens.access_token);
  if(!headers.has('ChatGPT-Account-Id')&&auth.tokens.account_id)headers.set('ChatGPT-Account-Id',auth.tokens.account_id);
  if(headers.get('ChatGPT-Account-Id')!==auth.tokens.account_id)onRoute?.({...route,accountKey:headers.get('ChatGPT-Account-Id')||null});
  if(!headers.has('Content-Type'))headers.set('Content-Type','application/json');
  if(!headers.has('Accept'))headers.set('Accept',body.stream?'text/event-stream':'application/json');
  outgoing=rawBody??JSON.stringify(body);
  return fetchImpl(url,{method:'POST',headers,body:outgoing,redirect:'error',signal});
}
