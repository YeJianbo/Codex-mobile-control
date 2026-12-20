import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import type {ServerConfig} from '../types.js';
import type {AgentSessionPort} from '../services/agentSessions.js';
import {agentNames} from '../services/agentProtocol.js';
import {constantTimeEquals} from '../services/constantTimeEquals.js';
import {bearerToken,hasPublicProxyMarker} from '../routes/auth.js';
import {enumerateHarnesses,setHarnessEnabled} from './switches.js';
import type {HarnessWatchers} from './watchers.js';

export type HarnessRoutesOptions={
  config:ServerConfig;
  agents:AgentSessionPort;
  watchers:HarnessWatchers;
  /** Re-read the disabled set after a switch change so health/updates stop probing it. */
  syncDisabled:()=>void;
};

/**
 * Harness switches. Reading is open to any paired device (the phone shows the
 * same state); changing one is an administrative action and runs locally.
 * Disabling a harness releases its agent host scope and stops its session
 * watcher, and refuses while that harness still has a running turn.
 */
export function registerHarnessRoutes(app:FastifyInstance,options:HarnessRoutesOptions){
  const {config,agents,watchers}=options;
  // Matches the preHandler's admin-token rule: loopback socket, no public proxy
  // marker, and the admin bearer token itself (not merely an authenticated device).
  const harnessSwitchLocal=(request:any)=>['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.ip)&&!hasPublicProxyMarker(request.headers)&&constantTimeEquals(bearerToken(request)??'',config.token);
  app.get('/api/settings/harnesses',async()=>({harnesses:enumerateHarnesses(config)}));
  // Both verbs: the console's /manage forwarder only relays GET and POST, while
  // direct console and phone callers use PUT.
  for(const method of ['PUT','POST'] as const)app.route({method,url:'/api/settings/harnesses',handler:async(request:any,reply:any)=>{
    if(!harnessSwitchLocal(request))return reply.code(403).send({error:'请在电脑本机管理 Harness 开关'});
    const body=z.object({agent:z.string().max(32),enabled:z.boolean(),force:z.boolean().optional()}).strict().parse(request.body);
    const agent=body.agent as import('../services/agentProtocol.js').Agent;
    if(!agentNames[agent])return reply.code(400).send({error:'未知的 Harness'});
    if(!body.enabled){
      const scope:null|'zcode'|'opencode'=agent==='zcode'?'zcode':agent==='opencode'?'opencode':null;
      // ZCode/OpenCode turns run inside their scoped agent host; disabling the
      // harness without resolving them would orphan the turn and its approvals.
      const active=scope?agents.scopeActive?.(scope)??0:0;
      if(active>0&&!body.force)return reply.code(409).send({error:`${agentNames[agent]} 仍有 ${active} 个运行中会话，请结束后再关闭`,active});
    }
    const harnesses=await setHarnessEnabled(config,agent,body.enabled);
    options.syncDisabled();
    const scopeAgent=agent==='zcode'||agent==='opencode'?agent:null;
    if(body.enabled){
      await watchers.mount();
      if(scopeAgent)agents.setScopeEnabled?.(scopeAgent,true);
    }else{
      if(agent==='deepseek'||agent==='zcode'||agent==='claude'||agent==='antigravity')await watchers.unmount(agent);
      if(scopeAgent){
        agents.setScopeEnabled?.(scopeAgent,false);
        agents.releaseScope?.(scopeAgent);
      }
    }
    app.log.info({agent,enabled:body.enabled},'harness switch changed');
    return {harnesses};
  }});
}
