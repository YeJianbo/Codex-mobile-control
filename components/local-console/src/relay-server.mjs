import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath} from 'node:url';
import {relayDesktop} from './claude-desktop.mjs';
import {networkError} from './network-error.mjs';
import {upstreamResponseHeaders} from './passthrough.mjs';
import {decodeModelBody,upstream} from './relay-core.mjs';
import {attachResponsesWebSocket} from './responses-websocket.mjs';
import {Store,json} from './store.mjs';
import {readErrorResponse,summarizeError} from './upstream-errors.mjs';
import {UsageService,usageObserver} from './usage.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
const version=json(path.join(here,'..','package.json')).version;
const relayBodyLimit=Number(process.env.LOCAL_CONSOLE_RELAY_BODY_LIMIT)||64*1024*1024;

async function readBody(req,limit,raw){let total=0;const chunks=[];for await(const chunk of req){total+=chunk.length;if(total>limit)throw new Error(`请求过大（超过 ${Math.max(1,Math.round(limit/1024/1024))} MB）`);chunks.push(chunk);}const bytes=Buffer.concat(chunks);return raw?bytes:JSON.parse(bytes.toString()||'{}');}

export function createRelayServer({home,port=Number(process.env.LOCAL_RELAY_PORT||25819),upstreamFetch=fetch}={}){
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('模型中转端口无效');
  const store=new Store(home),usageService=new UsageService(store);
  const metrics={requests:0,errors:0,lastRequest:null,activeRequests:0,startedAt:new Date().toISOString()};
  const origin=`http://127.0.0.1:${port}`;
  const server=http.createServer(async(req,res)=>{
    const send=(status,value)=>{if(res.headersSent)return;res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value));};
    if(![`127.0.0.1:${port}`,`localhost:${port}`].includes(req.headers.host)){send(403,{error:'仅允许本机访问'});return;}
    const pathname=new URL(req.url,origin).pathname;
    try{
      if(pathname==='/health'&&req.method==='GET'){send(200,{ok:true,application:'local-console-relay',version,port,metrics});return;}
      if(pathname.startsWith('/claude-desktop/')){await relayDesktop(req,res,{dir:store.dir});return;}
      if(!['/v1/responses','/v1/responses/compact','/relay/v1/responses','/relay/v1/responses/compact'].includes(pathname)||req.method!=='POST'){send(404,{error:'模型中转服务仅提供 Responses 接口'});return;}
      store.reload();
      const auth=store.auth();
      if(req.headers.authorization!=='Bearer '+auth.tokens.access_token){send(401,{error:{message:'本地认证失败'}});return;}
      if(req.headers.origin&&![origin,`http://localhost:${port}`].includes(req.headers.origin)){send(403,{error:'来源不允许'});return;}
      const rawBody=decodeModelBody(await readBody(req,relayBodyLimit,true),req.headers['content-encoding']);
      const body=JSON.parse(rawBody.toString());
      if(pathname.startsWith('/relay/')&&(!String(body.model).includes('::')||!store.resolveRoute(body.model).provider))throw new Error('独立中转入口只接受新增中转模型');
      const controller=new AbortController();
      const timer=setTimeout(()=>controller.abort(Object.assign(new Error('Upstream timeout'),{code:'UPSTREAM_TIMEOUT'})),300000);
      res.on('close',()=>{if(!res.writableEnded)controller.abort(Object.assign(new Error('Client closed'),{code:'CLIENT_CLOSED'}));});
      metrics.requests++;metrics.activeRequests++;metrics.lastRequest={at:new Date().toISOString(),model:body.model};
      const started=performance.now(),startedAt=Date.now();
      let accountKey=null,status=0,provider='openai',errorCode=null,errorSummary=null;
      const observer=usageObserver({startedAt:started});
      try{
        const response=await upstream(store,body,controller.signal,{onRoute:route=>{provider=route.provider?.id||'openai';accountKey=route.accountKey;},rawBody,requestHeaders:req.headers,resource:pathname.endsWith('/compact')?'responses/compact':'responses',fetchImpl:upstreamFetch});
        status=response.status;
        const headers=upstreamResponseHeaders(response.headers);
        headers['x-local-console-route']=provider==='openai'?'openai-passthrough':'relay';
        if(!response.ok){
          const failure=await readErrorResponse(response);
          errorSummary=failure.summary;errorCode=errorSummary.code||'UPSTREAM_HTTP_ERROR';
          headers['content-type']='application/json; charset=utf-8';delete headers['content-length'];
          res.writeHead(response.status,headers);res.end(JSON.stringify(failure.body));
        }else{
          observer.expectSSE(response.headers.get('content-type')?.includes('text/event-stream'));
          res.writeHead(response.status,headers);
          if(response.body)await pipeline(Readable.fromWeb(response.body),observer.stream,res);else res.end();
          errorSummary=observer.getFailure();if(errorSummary)errorCode=errorSummary.code||'UPSTREAM_STREAM_ERROR';
        }
      }catch(error){
        const failure=networkError(controller.signal.aborted?controller.signal.reason:error)||networkError(error);
        errorCode=failure?.code||'UPSTREAM_STREAM_ERROR';if(!status)status=failure?.status||502;
        errorSummary=summarizeError(status,{error:{code:errorCode,message:failure?.message||'上游响应流中断'}});
        throw error;
      }finally{
        clearTimeout(timer);metrics.activeRequests--;if(errorCode||status>=400)metrics.errors++;
        try{usageService.recordRequest({accountKey,startedAt,model:body.model,effort:body.reasoning?.effort,requestedTier:body.service_tier,sessionId:req.headers['session-id']||req.headers['thread-id']||req.headers['conversation-id'],provider,status,errorCode,errorSummary,durationMs:performance.now()-started,resource:pathname.endsWith('/compact')?'responses/compact':'responses',usage:observer.getUsage(),tier:observer.getTier(),timings:observer.getTimings()});}catch{}
      }
    }catch(error){
      if(!res.headersSent){const failure=networkError(error);if(failure){res.setHeader('Retry-After','1');send(failure.status,{error:{message:failure.message,type:'upstream_connection_error',code:failure.code}});}else send(Number.isInteger(error.statusCode)&&error.statusCode>=400&&error.statusCode<600?error.statusCode:400,{error:error.message});}else res.destroy();
    }
  });
  attachResponsesWebSocket(server,{
    authorize:req=>{
      if(![`127.0.0.1:${port}`,`localhost:${port}`].includes(req.headers.host))return 403;
      if(new URL(req.url,origin).pathname!=='/v1/responses')return 404;
      if(req.headers.origin&&![origin,`http://localhost:${port}`].includes(req.headers.origin))return 403;
      try{store.reload();return req.headers.authorization==='Bearer '+store.auth().tokens.access_token?200:401;}catch{return 401;}
    },
    request:(body,signal,requestHeaders,onRoute)=>{store.reload();return upstream(store,body,signal,{requestHeaders,onRoute,fetchImpl:upstreamFetch});},
    onRequest:model=>{metrics.requests++;metrics.activeRequests++;metrics.lastRequest={at:new Date().toISOString(),model};},
    onFinish:result=>{metrics.activeRequests--;if(result.errorCode||result.status>=400)metrics.errors++;try{usageService.recordRequest({...result,resource:'responses',transport:'local-websocket'});}catch{}},
  });
  server.on('close',()=>usageService.stop());
  return {server,store,usageService,metrics,port};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const args=process.argv.slice(2);const home=args.includes('--home')?args[args.indexOf('--home')+1]:process.env.CODEX_HOME||path.join(os.homedir(),'.codex');const port=Number(process.env.LOCAL_RELAY_PORT||25819);
  const {server}=createRelayServer({home,port});
  server.on('error',error=>{console.error(error.code==='EADDRINUSE'?'模型中转端口已占用':error.message);process.exitCode=1;});
  server.listen(port,'127.0.0.1',()=>console.log(`Local Relay http://127.0.0.1:${port}`));
  const close=()=>server.close(()=>process.exit(0));process.on('SIGINT',close);process.on('SIGTERM',close);
}
