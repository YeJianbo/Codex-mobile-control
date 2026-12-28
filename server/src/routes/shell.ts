import {rustDiagnostics} from '../services/rustTransport.js';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import QRCode from 'qrcode';
import {z} from 'zod';
import type {ServerConfig} from '../types.js';
import type {StateStore} from '../services/stateStore.js';
import type {EventHub} from '../services/eventHub.js';
import type {GatewayAuthManager, AuthenticatedIdentity} from './auth.js';
import {constantTimeEquals} from '../services/constantTimeEquals.js';
import {bearerToken,hasPublicProxyMarker,isPublicProxyRequest} from './auth.js';
import {getGatewayIdentity,requireAdmin,requireAdminOrPairedDevice} from './roleAuth.js';
import {verifyDeviceProof,deviceProofTarget} from '../services/deviceProof.js';
import {pairAddresses} from '../services/pairAddresses.js';
import {normalizePublicAccessUrl} from '../services/publicAccessUrl.js';
import {appHome} from '../services/paths.js';
import {rotateServerToken} from '../services/configStore.js';
import {protocolMetadata} from '../protocol.js';

export type ShellRoutesOptions={
  config:ServerConfig;
  store:StateStore;
  hub:EventHub;
  authManager:GatewayAuthManager;
  rustGateway:import('../transport/rustGateway.js').RustGateway;
  /** Managed-console paths that authenticate inside their own forwarder. */
  consoleManagementPublicPaths:ReadonlySet<string>;
  historyWorkerStatus:()=>unknown;
  eventLoopStatus:()=>unknown;
};

// Only the private worker health probe, pairing and authenticated APIs reach Fastify.
export function registerShellRoutes(app:FastifyInstance,options:ShellRoutesOptions){
  const {config,store,hub,authManager}=options;
  app.get('/health',async()=>({
    ok:true,
    ...protocolMetadata(),
    historyPersistence:{ok:hub.persistenceStatus().ok},
  }));

  app.addHook('preHandler',async(request,reply)=>{
    const pathname=new URL(request.url,`http://${request.headers.host??'localhost'}`).pathname;
    if(options.consoleManagementPublicPaths.has(pathname))return;
    if(pathname==='/health'||pathname.startsWith('/preview/site/')||pathname.startsWith('/preview/file/')||pathname==='/api/pair/claim'){
      return;
    }
    const url=new URL(request.url,`http://${request.headers.host??'localhost'}`);
    const queryToken=url.searchParams.get('token');
    const identity=await authManager.authenticateHttpRequest(request,queryToken);
    if(!identity){
      await reply.code(401).send({error:'unauthorized'});
      return;
    }
    (request as typeof request&{gatewayIdentity?:AuthenticatedIdentity}).gatewayIdentity=identity;
    const viaPublic=isPublicProxyRequest(request.headers);
    const certificate=identity.isAdmin?undefined:identity.certificate;
    if((viaPublic&&!certificate)||(certificate&&(
      !await verifyDeviceProof(options.rustGateway,certificate,request.method,deviceProofTarget(request.url,request.headers),request.headers)
      ||!authManager.isIdentityActive(identity)||store.certificateForTokenHash(identity.tokenHash)!==certificate))){
      await reply.code(401).send({error:'device_certificate_required'});
      return;
    }

    const guard=identity.access!.guard;
    if(guard!=='authenticated'&&!await requireAdminOrPairedDevice(request,reply,{localOnly:guard==='local'}))return;
  });

  app.get('/api/diagnostics/performance',async(_request,reply)=>reply.header('Cache-Control','no-store').send({
    rust:rustDiagnostics(),history:options.historyWorkerStatus(),events:hub.performanceStatus(),eventLoop:options.eventLoopStatus(),
  }));

  app.get('/api/devices',async(request,reply)=>{
    const identity=getGatewayIdentity(request);
    if(!identity)return reply.code(401).send({error:'unauthorized'});
    if(identity.isAdmin)return {devices:store.devices};
    return {devices:identity.deviceId?store.devices.filter(device=>device.id===identity.deviceId):[]};
  });

  const pairDeviceSchema=z.object({
    code:z.string().min(4),
    name:z.string().optional(),
    certificate:z.string().min(100).max(12000).optional(),
  });
  const createPairingResponse=async(request:{query:unknown})=>{
    const pairing=await store.createPairing();
    const certificateSha256=options.rustGateway.certificateSha256;
    const addresses=pairAddresses(config.host,config.port,Boolean(certificateSha256));
    const requested=(request.query as {baseUrl?:string})?.baseUrl;
    const baseUrl=addresses.find(a=>a.url===requested)?.url||publicBaseUrl(config,Boolean(certificateSha256));
    const remote=await fs.readFile(path.join(appHome(),'public-access.json'),'utf8').then(value=>(JSON.parse(value) as {publicUrl?:string}).publicUrl).catch(()=>undefined);
    let publicUrl='';
    if(remote)try{publicUrl=normalizePublicAccessUrl(remote);}catch{}
    const setupUrl=`codex-control://pair?baseUrl=${encodeURIComponent(baseUrl)}&code=${encodeURIComponent(pairing.code)}${certificateSha256?`&certSha256=${certificateSha256}`:''}${publicUrl?`&publicUrl=${encodeURIComponent(publicUrl)}`:''}`;
    return {
      code:pairing.code,
      addresses,
      baseUrl,
      expiresAt:pairing.expiresAt,
      setupUrl,
      certificateSha256,
      publicUrl,
      qrSvg:await QRCode.toString(setupUrl,{
        type:'svg',
        margin:4,
        width:220,
        errorCorrectionLevel:'M',
      }),
    };
  };

  const handlePairStart=async(request:FastifyRequest,reply:FastifyReply)=>{
    const identity=await requireAdmin(request,reply,{message:'需要管理员权限才能创建配对码'});
    if(!identity)return;
    return createPairingResponse(request);
  };

  app.get('/api/pair/start',handlePairStart);
  app.post('/api/pair/start',handlePairStart);

  app.post('/api/pair/claim',async request=>{
    const body=pairDeviceSchema.parse(request.body);
    if(body.certificate&&!await verifyDeviceProof(options.rustGateway,body.certificate,request.method,deviceProofTarget(request.url,request.headers),request.headers))throw new Error('手机证书签名无效');
    if(hasPublicProxyMarker(request.headers)&&!body.certificate)throw new Error('公网配对需要手机证书');
    const result=await store.consumePairing({
      code:body.code,
      certificate:body.certificate,
      name:body.name,
      userAgent:request.headers['user-agent'],
    });
    return result;
  });

  app.delete('/api/devices/:deviceId',async(request,reply)=>{
    const identity=getGatewayIdentity(request);
    if(!identity)return reply.code(401).send({error:'unauthorized'});
    const params=request.params as {deviceId:string};
    if(!identity.access?.device){
      return reply.code(403).send({error:'需要管理员权限才能管理其他设备'});
    }
    const device=await store.revokeDevice(params.deviceId);
    hub.closeUnauthorized();
    return {device};
  });

  app.post('/api/auth/session',async(request,reply)=>{
    const identity=(request as typeof request&{gatewayIdentity?:AuthenticatedIdentity}).gatewayIdentity;
    if(!identity)return reply.code(401).send({error:'unauthorized'});
    const secure=Boolean(config.https?.enabled||request.protocol==='https');
    const {cookie,expiresAt}=await authManager.createWebSession(identity,{secure});
    return reply
      .header('Set-Cookie',cookie)
      .header('Cache-Control','no-store')
      .send({ok:true,kind:identity.isAdmin?'admin':'device',expiresAt});
  });

  app.get('/api/auth/session',async(request,reply)=>{
    const identity=(request as typeof request&{gatewayIdentity?:AuthenticatedIdentity}).gatewayIdentity;
    if(!identity)return reply.code(401).send({error:'unauthorized'});
    return reply
      .header('Cache-Control','no-store')
      .send({authenticated:true,kind:identity.isAdmin?'admin':'device',authSource:identity.authSource});
  });

  app.post('/api/auth/logout',async(request,reply)=>{
    const identity=(request as typeof request&{gatewayIdentity?:AuthenticatedIdentity}).gatewayIdentity;
    if(identity?.sessionId){
      const revoked=authManager.revokeWebSession(identity.sessionId);
      hub.closeUnauthorized();
      await revoked;
    }
    const secure=Boolean(config.https?.enabled||request.protocol==='https');
    return reply
      .header('Set-Cookie',authManager.expiredCookieHeader(secure))
      .header('Cache-Control','no-store')
      .send({ok:true});
  });

  app.post('/api/auth/ws-ticket',async(request,reply)=>{
    const identity=(request as typeof request&{gatewayIdentity?:AuthenticatedIdentity}).gatewayIdentity;
    if(!identity)return reply.code(401).send({error:'unauthorized'});
    const {ticket,expiresAt}=await authManager.issueWsTicket(identity);
    return reply.header('Cache-Control','no-store').send({ticket,expiresAt});
  });

  app.post('/api/auth/token/rotate',async(request,reply)=>{
    const identity=getGatewayIdentity(request);
    if(!identity)return reply.code(401).send({error:'unauthorized'});
    const headerToken=bearerToken(request);
    if(!headerToken&&identity.authSource!=='cookie')return reply.code(400).send({error:'rotation_requires_authorization_header'});
    if((headerToken&&constantTimeEquals(headerToken,config.token))||(!headerToken&&identity?.isAdmin)){
      const token=await rotateServerToken(config);
      hub.closeUnauthorized();
      return {kind:'admin',token};
    }
    const rotated=headerToken
      ?await store.rotateDeviceToken(headerToken,{userAgent:request.headers['user-agent']})
      :identity
        ?await store.rotateDeviceByTokenHash(identity.tokenHash,{userAgent:request.headers['user-agent']})
        :null;
    if(!rotated)return reply.code(401).send({error:'unauthorized'});
    hub.closeUnauthorized();
    return {kind:'device',token:rotated.token,device:rotated.device};
  });
}

/**
 * Best LAN address for the QR/deep link. Prefers a concrete bind host, then an
 * RFC1918 address, and only falls back to loopback when nothing else exists.
 */
export function publicBaseUrl(config:ServerConfig,encrypted=Boolean(config.https?.enabled)):string{
  const preferred=pairAddresses(config.host,config.port,encrypted)[0];
  if(preferred)return preferred.url;
  const scheme=encrypted?'https':'http';
  if(config.host!=='0.0.0.0')return `${scheme}://${config.host}:${config.port}`;
  const address=Object.values(os.networkInterfaces()).flat().find(item=>item&&!item.internal&&item.family==='IPv4'&&/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(item.address));
  return `${scheme}://${address?.address??'127.0.0.1'}:${config.port}`;
}
