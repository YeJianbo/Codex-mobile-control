import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import type {ServerConfig} from '../types.js';
import type {CodexAppServerClient} from '../codex/appServerClient.js';
import type {SessionManager} from '../services/sessionManager.js';
import {updateServerConfig} from '../services/configStore.js';
import {agentNames,configurePublicAgentAccess,publicAgentAllowed} from '../services/agentProtocol.js';
import {readRemoteAutoApproval,writeRemoteAutoApproval} from '../services/remoteApprovalSettings.js';
import {readCustomAcp,saveCustomAcp} from '../services/customAcp.js';
import {constantTimeEquals} from '../services/constantTimeEquals.js';
import {bearerToken,hasPublicProxyMarker} from './auth.js';
import {isLoopbackIp,requireAdmin,requireAdminOrPairedDevice} from './roleAuth.js';

export function registerGatewaySettings(app:FastifyInstance,config:ServerConfig,codex:CodexAppServerClient,sessions:SessionManager):void {
  app.get('/api/settings/remote-approval',async()=>({desktopAutoApprove:await readRemoteAutoApproval(),...await codex.readDesktopApprovalStatus()}));
  const harnessAccess=()=>({agents:Object.entries(agentNames).map(([agent,name])=>({agent,name,enabled:publicAgentAllowed(agent as keyof typeof agentNames)}))});
  app.get('/api/settings/harness-access',async()=>harnessAccess());
  app.put('/api/settings/harness-access',async(request,reply)=>{
    if(!await requireAdmin(request,reply,{message:'需要管理员权限才能修改公网助手权限'}))return;
    const agents=z.object({codex:z.boolean().optional(),claude:z.boolean().optional(),antigravity:z.boolean().optional(),grok:z.boolean().optional(),deepseek:z.boolean().optional(),hermes:z.boolean().optional(),opencode:z.boolean().optional(),zcode:z.boolean().optional(),pi:z.boolean().optional(),acp:z.boolean().optional()}).strict().parse(z.object({agents:z.unknown()}).strict().parse(request.body).agents);
    await updateServerConfig(config,draft=>{draft.publicAgents={...draft.publicAgents,...agents};});
    configurePublicAgentAccess(config.publicAgents);
    return harnessAccess();
  });
  const localAdmin=(request:any)=>isLoopbackIp(request.ip)&&!hasPublicProxyMarker(request.headers)&&constantTimeEquals(bearerToken(request)??'',config.token);
  app.get('/api/settings/custom-acp',async(request,reply)=>{if(!localAdmin(request))return reply.code(403).send({error:'请在电脑本机管理 ACP 助手'});return {agents:readCustomAcp()};});
  app.put('/api/settings/custom-acp',async(request,reply)=>{if(!localAdmin(request))return reply.code(403).send({error:'请在电脑本机管理 ACP 助手'});const body=z.object({agents:z.unknown()}).strict().parse(request.body);return {agents:await saveCustomAcp(body.agents)};});
  app.get('/api/settings/capacity-retry',async()=>({enabled:config.capacityAutoRetry===true,maxAttempts:null,...sessions.capacityRetryStatus()}));
  app.put('/api/settings/capacity-retry',async(request,reply)=>{
    if(!await requireAdminOrPairedDevice(request,reply,{message:'需要管理员权限才能修改容量自动重试'}))return;
    const {enabled}=z.object({enabled:z.boolean()}).parse(request.body);
    await updateServerConfig(config,draft=>{draft.capacityAutoRetry=enabled;});
    sessions.setCapacityAutoRetry(config.capacityAutoRetry===true);
    return {enabled,maxAttempts:null};
  });
  app.put('/api/settings/remote-approval',async(request,reply)=>{
    if(!await requireAdmin(request,reply,{message:'需要管理员权限才能修改远程自动审批'}))return;
    const {desktopAutoApprove}=z.object({desktopAutoApprove:z.boolean()}).parse(request.body);
    await writeRemoteAutoApproval(desktopAutoApprove);
    return {desktopAutoApprove,...(desktopAutoApprove?await sessions.approvePendingAutomatically():{accepted:0,failed:0}),...await codex.readDesktopApprovalStatus()};
  });
}
