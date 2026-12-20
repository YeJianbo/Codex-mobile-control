// The authenticated loopback entry to the local gateway, shared by every
// harness-side client that talks to it out-of-process.
//
// Why a separate module: the peer-only MCP server (cross-harness-mcp.mjs) and the
// Pi peer extension both need the same request rules. The Pi extension runs
// inside a Pi child process, where importing cross-harness-mcp.mjs would drag the
// whole MCP SDK, zod and the panel launcher into that process for no reason, so
// this file is deliberately small.
//
// What it owns:
//   - the gateway address and bearer token, read from the gateway's own
//     server.json (CODEX_MOBILE_CONTROL_HOME or ~/.codex-mobile-control). The
//     token is never placed in a child environment and never returned to a model.
//   - an ABSOLUTE deadline per request: AbortSignal.timeout(45s) by default,
//     combined with the caller's own abort signal, so a caller that passes no
//     signal still cannot hang a tool call forever.
//   - loopback-only targets, HTTPS CA pinning when the gateway is secure, and a
//     bounded response size.
//
// Dependency closure: node:fs/promises, node:http, node:https, node:os,
// node:path ONLY. It is shipped with server/scripts (the installer already
// carries that directory for the peer-only MCP entry), so both existing callers
// resolve it without any extra package.
import {readFile} from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

export const maximumResponseBytes=2*1024*1024;
export const defaultRequestTimeoutMs=45000;
const defaultCertificatePath=home=>path.join(home,'certs','gateway-cert.pem');

export async function gatewayConfig(signal){
  const home=process.env.CODEX_MOBILE_CONTROL_HOME||path.join(os.homedir(),'.codex-mobile-control');
  let config;
  try{config=JSON.parse(await readFile(path.join(home,'server.json'),{encoding:'utf8',signal}));}
  catch{signal?.throwIfAborted();throw Error('找不到本机网关配置，请先启动 Codex Mobile Control Gateway');}
  if(typeof config.token!=='string'||!config.token||!Number.isInteger(config.port)||config.port<1||config.port>65535)
    throw Error('本机网关配置不完整');
  const secure=config.https?.enabled===true;
  let agent;
  if(secure){
    const certPath=path.resolve(config.https?.certPath||defaultCertificatePath(home));
    let ca;
    try{ca=await readFile(certPath,{signal});}
    catch{signal?.throwIfAborted();throw Error('读取本机网关证书失败，未关闭 HTTPS 证书校验');}
    agent=new https.Agent({ca});
  }
  return {base:new URL(`${secure?'https':'http'}://127.0.0.1:${config.port}`),token:config.token,agent};
}

export async function requestGateway(method,pathname,body,timeoutMs=defaultRequestTimeoutMs,outerSignal,extraHeaders,onSignal){
  const deadline=AbortSignal.timeout(timeoutMs);
  const signal=outerSignal?AbortSignal.any([deadline,outerSignal]):deadline;
  const config=await gatewayConfig(signal),target=new URL(pathname,config.base);
  signal.throwIfAborted();
  if(target.origin!==config.base.origin)throw Error('网关请求只能访问本机回环地址');
  const payload=body===undefined?undefined:Buffer.from(JSON.stringify(body));
  // Caller-supplied extra headers (the per-session peer proof) are merged
  // under strict name rules; authorization/host/framing headers can never be
  // overridden through this parameter.
  const safeExtraHeaders={};
  if(extraHeaders&&typeof extraHeaders==='object')for(const [name,value] of Object.entries(extraHeaders)){
    if(typeof value!=='string'||!/^[a-z0-9-]+$/i.test(name))continue;
    const lower=name.toLowerCase();
    if(['authorization','host','content-length','content-type'].includes(lower))continue;
    safeExtraHeaders[lower]=value.slice(0,512);
  }
  const transport=config.base.protocol==='https:'?https:http;
  return new Promise((resolve,reject)=>{
    let settled=false,attempt=0,retry,active;
    const finish=(error,value)=>{
      if(settled)return;
      settled=true;
      clearTimeout(retry);
      signal.removeEventListener('abort',onAbort);
      config.agent?.destroy();
      if(error)reject(error);else resolve(value);
    };
    const interrupted=message=>Object.assign(Error(message),{gatewayDelivery:'unknown'});
    const onAbort=()=>{finish(Error('本机网关请求超时或已取消'));active?.destroy();};
    signal.addEventListener('abort',onAbort,{once:true});
    function connect(){
      if(settled)return;
      let sent=false;
      const req=transport.request(target,{method,agent:config.agent,headers:{authorization:`Bearer ${config.token}`,...safeExtraHeaders,...(payload?{'content-type':'application/json','content-length':String(payload.byteLength)}:{})}},res=>{
        const chunks=[];let size=0;
        const watching=onSignal&&res.statusCode===200&&res.headers['content-type']?.startsWith('application/octet-stream');
        res.on('data',chunk=>{
          if(watching){if(chunk.includes(1))onSignal();return;}
          size+=chunk.length;if(size>maximumResponseBytes){req.destroy(Error('网关响应超过大小限制'));return;}chunks.push(chunk);
        });
        res.on('end',()=>{
          if(watching)return finish();
          let value;
          try{value=JSON.parse(Buffer.concat(chunks).toString('utf8'));}
          catch{return finish(interrupted('网关返回了无效响应'));}
          if((res.statusCode||500)<200||(res.statusCode||500)>=300){
            const message=value?.error||value?.message||`网关请求失败（HTTP ${res.statusCode}）`;
            return finish(Error(String(message).slice(0,500)));
          }
          finish(undefined,value);
        });
        res.on('error',error=>finish(interrupted(`读取网关响应失败：${error.message}`)));
        res.on('close',()=>{if(!res.complete)finish(interrupted('网关响应在返回完整结果前断开'));});
      });
      active=req;
      req.once('socket',socket=>{
        const send=()=>{
          if(settled||active!==req||req.destroyed)return;
          sent=true;
          req.end(payload);
        };
        if(socket.connecting||socket.secureConnecting)socket.once(config.agent?'secureConnect':'connect',send);
        else send();
      });
      req.on('error',error=>{
        if(settled||active!==req)return;
        // Only a refused connection can wait for a gateway cutover. A
        // disconnect after send cannot tell us whether the round committed.
        const delay=[200,400,800,1200,1400,1400][attempt];
        if(!sent&&!req.headersSent&&error.code==='ECONNREFUSED'&&delay){
          active=undefined;
          attempt++;
          retry=setTimeout(connect,delay);
          return;
        }
        const message=`连接本机网关失败：${error.message}`;
        finish(sent?interrupted(message):Error(message));
      });
    }
    connect();
  });
}
