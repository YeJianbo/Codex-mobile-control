// OpenCode 2 entrypoint. Configured local plugins must be directories, so this
// lives in its own directory and OpenCode 2 loads it through the `plugins`
// config entry the gateway injects. The hook event carries the same session and
// tool-call identifiers the ACP permission request uses, which is what lets the
// gateway answer one mobile prompt for both paths.
import {openPolicyChannel} from '../opencode-mobile-policy-shared.mjs';

export default {
  id: 'codex-mobile-control.policy',
  async setup(ctx){
    const policy=await openPolicyChannel(ctx.options);
    await ctx.tool.hook('execute.before',event=>policy.decide({sessionID:event.sessionID,callID:event.id,tool:event.tool,args:event.input}));
  },
};
