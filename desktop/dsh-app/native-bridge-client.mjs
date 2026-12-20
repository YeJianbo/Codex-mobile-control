// Vendored copy of server/scripts/dsh-bridge-client.mjs for the packaged
// desktop shell (the asar bundle does not include server/). NativeDshHost
// prefers the server copy when running from a checkout and falls back to
// this file; keep the wire surface identical when either side changes.
//
// Gateway-side client for the DSH in-process bridge plugin
// (server/scripts/dsh-mobile-bridge.mjs). Reads the plugin's endpoint file
// (Bearer token stays on this machine and is never logged), consumes the SSE
// stream, and maps the bridge HTTP surface onto plain async methods.
//
// Transport is the host's own HTTP/SSE — no custom protocol. The plugin writes
// one endpoint-<pid>.json per DSH host process. Session operations resolve the
// live owner before selecting a cold-capable host.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const bridgeHome=()=>process.env.CMC_DSH_BRIDGE_HOME||path.join(os.homedir(),'.codex-mobile-control','dsh-bridge');

async function pidAlive(pid){
  if(!Number.isInteger(pid)||pid<=0)return false;
  try{process.kill(pid,0);return true;}catch(error){return error?.code==='EPERM';}
}

/** Enumerate live bridge endpoints, newest first. */
export async function discoverEndpoints(home=bridgeHome()){
  const dir=home;
  let files;
  try{files=await fs.promises.readdir(dir);}catch{return[];}
  const endpoints=[];
  for(const file of files){
    if(!file.startsWith('endpoint-')||!file.endsWith('.json'))continue;
    try{
      const raw=JSON.parse(await fs.promises.readFile(path.join(dir,file),'utf8'));
      const pid=Number(raw.pid);
      if(!raw.url||!raw.token)continue;
      if(!await pidAlive(pid))continue;
      endpoints.push({url:raw.url,token:raw.token,pid,version:raw.version,startedAt:raw.startedAt?Date.parse(raw.startedAt):0,file});
    }catch{/* unreadable or partial write from a starting host; skip */}
  }
  endpoints.sort((a,b)=>b.startedAt-a.startedAt);
  return endpoints;
}

/** Resolve the single endpoint the gateway should use, or null when no DSH bridge host is live. */
export async function discoverBridge(home=bridgeHome()){
  const endpoints=await discoverEndpoints(home);
  return endpoints[0]??null;
}

export class DshBridgeError extends Error{
  constructor(message,{status,code,body}={}){
    super(message);
    this.name='DshBridgeError';
    this.status=status;
    this.code=code;
    this.body=body;
  }
}

export class DshBridgeClient{
  constructor({url,token,fetchImpl=globalThis.fetch}={}){
    if(!url||!token)throw new Error('DshBridgeClient requires {url,token} from a bridge endpoint file');
    this.url=url.replace(/\/$/,'');
    this.token=token;
    this.fetch=fetchImpl;
    this.listeners=new Map(); // event -> Set(handler)
    this.controller=null;
    this.clientId=null;
    this.ready=null;
    this.cursorBySession=new Map(); // last durable seq per attached session
  }

  static async connect(home=bridgeHome(),{fetchImpl,sessionId}={}){
    const endpoints=await discoverEndpoints(home);
    let cold=null;
    for(const endpoint of endpoints){
      const client=new DshBridgeClient({url:endpoint.url,token:endpoint.token,fetchImpl});
      client.endpoint=endpoint;
      const state=await client.state(AbortSignal.timeout(5000));
      if(!state.capabilities?.includes('prompt'))continue;
      if(!sessionId)return client;
      const owner=await client.call('/session/owner',{body:{sessionId},signal:AbortSignal.timeout(5000)});
      if(owner.live)return client;
      cold??=client;
    }
    return cold;
  }

  async call(route,{method='POST',body,signal}={}){
    const response=await this.fetch(`${this.url}${route}`,{
      method,
      signal:signal??AbortSignal.timeout(30000),
      headers:{'Authorization':`Bearer ${this.token}`,...(body!==undefined?{'Content-Type':'application/json'}:{})},
      body:body!==undefined?JSON.stringify(body):undefined
    });
    let payload=null;
    try{payload=await response.json();}catch{/* non-JSON error body */}
    if(!response.ok||payload?.ok===false){
      throw new DshBridgeError(payload?.error||`bridge ${route} failed`,{status:response.status,code:payload?.code,body:payload});
    }
    return payload;
  }

  state(signal){return this.call('/state',{method:'GET',signal});}
  sessions(signal){return this.call('/sessions',{method:'GET',signal});}
  models(signal){return this.call('/models',{method:'GET',signal});}
  createSession(cwd,signal,sessionId){return this.call('/session/create',{body:{cwd,sessionId},signal});}
  selectModel(sessionId,selection){return this.call('/session/model',{body:{sessionId,...selection}});}
  setPermission(sessionId,permission){return this.call('/session/permission',{body:{sessionId,permission}});}
  control(sessionId,operation){return this.call('/session/control',{body:{...operation,sessionId},signal:AbortSignal.timeout(130000)});}
  page(sessionId,throughSeq,{beforeSeq,maxMessages,signal}={}){
    return this.call('/session/page',{body:{sessionId,throughSeq,beforeSeq,maxMessages},signal});
  }
  /** mode: 'queue' | 'steer'; requestId is idempotent on the host controller.
   * The 130s cap outlasts the bridge's own 120s prompt deadline so a wedged
   * host surfaces the bridge's error instead of an opaque client abort. */
  prompt(sessionId,text,{mode='queue',requestId,signal,content}={}){
    return this.call('/prompt',{body:{sessionId,text,mode,requestId,content},signal:AbortSignal.any([signal,AbortSignal.timeout(130000)].filter(Boolean))});
  }
  /** 30s, aligned with the bridge's own cancel deadline. */
  cancel(sessionId,signal){
    return this.call('/cancel',{body:{sessionId},signal:AbortSignal.any([signal,AbortSignal.timeout(30000)].filter(Boolean))});
  }
  approvalAnswer(requestId,decision){return this.call('/approval.answer',{body:{requestId,decision}});}
  questionAnswer(requestId,answers){return this.call('/question.answer',{body:{requestId,answers}});}
  /** Redacted Host settings document view (all registered namespaces). */
  settingsDescribe(signal){return this.call('/settings/describe',{method:'GET',signal});}
  /** Path ops against one namespace; host answers the updated redacted view. */
  settingsMutate(ns,ops,expectedRevision){return this.call('/settings/mutate',{body:{ns,ops,expectedRevision}});}
  /** Merge patch into one namespace's user section; host answers the updated redacted view. */
  settingsUpdate(ns,patch,expectedRevision){return this.call('/settings/update',{body:{ns,patch,expectedRevision}});}
  /** Open the Host's own settings document (profile patch) in the native editor. Never takes a path. */
  openSettingsDocument(){return this.call('/settings/openSettingsDocument',{body:{}});}
  attach(sessionId){return this.call('/attach',{body:{clientId:this.clientId,sessionId}});}
  detach(sessionId){return this.call('/detach',{body:{clientId:this.clientId,sessionId}});}

  on(event,handler){
    if(!this.listeners.has(event))this.listeners.set(event,new Set());
    this.listeners.get(event).add(handler);
    return()=>this.listeners.get(event)?.delete(handler);
  }

  dispatch(event,data){
    if(event==='session.event'&&data?.sessionId&&Number.isInteger(data.event?.seq)){
      this.cursorBySession.set(data.sessionId,data.event.seq);
    }
    for(const handler of this.listeners.get(event)??[])handler(data);
  }

  /** Open the SSE stream. Resolves with the ready frame; frames flow via on(). */
  async open({signal}={}){
    if(this.controller)return this.ready;
    signal?.throwIfAborted();
    const controller=new AbortController();
    this.controller=controller;
    const onOuterAbort=()=>controller.abort(signal?.reason);
    signal?.addEventListener('abort',onOuterAbort,{once:true});
    let resolveReady,rejectReady;
    this.ready=new Promise((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});
    // Observe rejection even when fetch fails before open returns its ready promise.
    this.ready.catch(()=>{});
    const readyTimeout=setTimeout(()=>controller.abort(new Error('DSH bridge ready timed out')),10000);
    const localDispatch=(event,data)=>{
      if(event==='ready'){clearTimeout(readyTimeout);this.clientId=data.clientId;resolveReady(data);}
      this.dispatch(event,data);
    };
    try{
      const response=await this.fetch(`${this.url}/events`,{
        signal:controller.signal,
        headers:{'Authorization':`Bearer ${this.token}`,'Accept':'text/event-stream'}
      });
      if(!response.ok||!(response.body instanceof ReadableStream)){
        throw new DshBridgeError(`bridge events stream failed: HTTP ${response.status}`,{status:response.status});
      }
      const reader=response.body.getReader();
      const decoder=new TextDecoder();
      let buffer='';
      (async()=>{
        try{
          for(;;){
            const {done,value}=await reader.read();
            if(done)break;
            buffer+=decoder.decode(value,{stream:true});
            let index;
            while((index=buffer.indexOf('\n\n'))>=0){
              const frame=buffer.slice(0,index);
              buffer=buffer.slice(index+2);
              let event='message',dataLines=[];
              for(const line of frame.split('\n')){
                if(line.startsWith('event: '))event=line.slice(7).trim();
                else if(line.startsWith('data: '))dataLines.push(line.slice(6));
              }
              if(dataLines.length===0)continue; // comment/ping keepalive
              let data;
              try{data=JSON.parse(dataLines.join('\n'));}catch{continue;}
              localDispatch(event,data);
            }
          }
        }catch{/* stream ended (host exit or abort); listeners see 'close' below */}
        finally{
          clearTimeout(readyTimeout);
          signal?.removeEventListener('abort',onOuterAbort);
          reader.releaseLock();
          rejectReady(new Error('DSH bridge stream closed before ready'));
          if(this.controller===controller)this.controller=null;
          for(const handler of this.listeners.get('close')??[])handler({});
        }
      })();
    }catch(error){
      clearTimeout(readyTimeout);
      signal?.removeEventListener('abort',onOuterAbort);
      rejectReady(error);
      this.controller=null;
      throw error;
    }
    return this.ready;
  }

  async close(){
    this.controller?.abort();
    this.controller=null;
  }
}

export default DshBridgeClient;
