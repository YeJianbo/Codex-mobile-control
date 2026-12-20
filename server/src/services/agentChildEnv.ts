import path from 'node:path';
import {agyCliIsolation} from './agyCliProfile.js';
// Credential-shaped variables from the gateway/host environment must not leak
// into a different product's CLI: each harness keeps its native login and its
// own configuration namespace, so cross-product API keys, auth tokens, secrets,
// provider routing endpoints and parent model aliases are dropped at launch.
// Everything else — HOME/USERPROFILE, PATH, proxy, CA certificates, system
// variables — passes through untouched: this is removal-based filtering, not an
// allowlist, so it can only remove variables, never lose a needed one that is
// not credential-shaped. Variables the adapter sets explicitly for this agent
// win over the filter (they are that product's own configuration, e.g. the ECNU
// key for Pi, ZCode credential file paths, the Hermes extension path), and the
// agent's own product namespace is never filtered because its CLI may
// legitimately read its native credentials from the environment.
const productPrefixes:Record<string,string[]>={
  claude:['ANTHROPIC_','CLAUDE_'],
  deepseek:['DSH_','DEEPSEEK_'],
  hermes:['HERMES_'],
  opencode:['OPENCODE_'],
  zcode:['ZCODE_'],
  grok:['GROK_','XAI_'],
  antigravity:['AGY_','GEMINI_','GOOGLE_'],
  pi:['PI_','ECNU_'],
  commandcode:['COMMAND_CODE_'],
};
// Custom ACP commands are the user's own explicit configuration; their
// environment needs are unknown to us, so nothing is filtered there.
const unfilteredAgents=new Set(['acp']);
const credentialLike=/(api_?key|auth_?token|_token$|_secret|_base_url$|_endpoint$|access_key)/i;
// Parent model-alias routing must not silently pick another CLI's models.
const modelAliases=/^(ANTHROPIC_MODEL|ANTHROPIC_SMALL_FAST_MODEL|ANTHROPIC_DEFAULT_(OPUS|SONNET|HAIKU)_MODEL|OPENAI_MODEL)$/i;

// Builds the full environment for a CLI agent child process: the inherited
// gateway environment minus credential-shaped variables belonging to other
// products, merged with the adapter's explicit variables.
export function agentChildEnvironment(agent:string,extra:Record<string,string|undefined>={},model?:string):Record<string,string>{
  // AGY CLI account isolation: SSH-shaped markers switch the CLI to its native
  // file-based token store so CLI-side processes use the CLI account while the
  // desktop keeps the keyring. Explicit adapter variables still win.
  const merged=agent==='antigravity'?{...agyCliIsolation(model).environment,...extra}:extra;
  const environment:Record<string,string>={};
  const own=productPrefixes[agent]??[];
  for(const [key,value] of Object.entries(process.env)){
    if(value===undefined)continue;
    if(!unfilteredAgents.has(agent)&&!own.some(prefix=>key.startsWith(prefix))&&(credentialLike.test(key)||modelAliases.test(key)))continue;
    environment[key]=value;
  }
  for(const [key,value] of Object.entries(merged))if(value!==undefined)environment[key]=value;
  if(process.platform==='win32'&&agent==='antigravity'){
    // Managed hosts can start with a minimal PATH. AGY resolves its shell by
    // name, so make Windows PowerShell available to its command tools.
    const pathKey=Object.keys(environment).find(key=>key.toLowerCase()==='path')??'Path';
    const shellDirectory=path.join(process.env.SystemRoot!,'System32','WindowsPowerShell','v1.0');
    const entries=environment[pathKey]?.split(path.delimiter).filter(Boolean)??[];
    if(!entries.some(entry=>path.normalize(entry).replace(/\\+$/,'').toLowerCase()===shellDirectory.toLowerCase())){
      environment[pathKey]=[...entries,shellDirectory].join(path.delimiter);
    }
  }
  // AGY's background version check can open a Terminal window, including when launched by ZCode.
  if(process.platform==='win32'&&(agent==='antigravity'||agent==='zcode'))environment.AGY_CLI_DISABLE_AUTO_UPDATE='true';
  return environment;
}
