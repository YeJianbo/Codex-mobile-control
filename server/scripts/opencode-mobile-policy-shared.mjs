// Shared permission-channel logic for the OpenCode mobile policy plugin. The
// gateway injects an endpoint plus a one-shot token through the plugin options;
// both CLI dialects call the same channel, only their entrypoint differs.
const channel=(options)=>{
  const endpoint=options?.endpoint,token=options?.token;
  if(typeof endpoint!=='string'||!/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint)||typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))throw Error('Missing mobile permission channel');
  return {endpoint,token};
};

async function request(connection,route,value,timeout){
  const response=await fetch(connection.endpoint+route,{method:'POST',headers:{authorization:`Bearer ${connection.token}`,'content-type':'application/json'},body:JSON.stringify(value),...(timeout?{signal:AbortSignal.timeout(timeout)}:{})});
  if(!response.ok)throw Error('Mobile permission channel rejected request');
  const result=await response.json();return result.allowed===true;
}

/**
 * Handshake the gateway channel and return the per-call gate. The native tool
 * still performs its own permission checks after this hook; a gateway grant
 * never overrides a native deny.
 */
export async function openPolicyChannel(options){
  const connection=channel(options);
  if(!await request(connection,'/ready',{},10000))throw Error('Mobile permission channel not ready');
  return {
    async decide({sessionID,callID,tool,args}){
      const allowed=await request(connection,'/approve',{sessionID,callID,tool,args}).catch(()=>false);
      if(!allowed)throw Error('Tool execution rejected by mobile permission policy');
    },
  };
}
