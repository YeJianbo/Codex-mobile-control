// OpenCode 1 entrypoint. Runs only in the spawned OpenCode process; OpenCode 2
// loads `opencode-mobile-policy-v2/index.mjs`, which shares this channel logic.
import {openPolicyChannel} from './opencode-mobile-policy-shared.mjs';

export default async function mobilePolicy(_input,options){
  const policy=await openPolicyChannel(options);
  return {
    async 'tool.execute.before'(input,output){
      await policy.decide({sessionID:input.sessionID,callID:input.callID,tool:input.tool,args:output.args});
    },
  };
}
