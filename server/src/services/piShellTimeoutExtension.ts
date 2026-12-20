// Pi's built-in bash/powershell tools accept an optional `timeout` (seconds) but
// have NO default: a model that omits it can hang a session for an hour on a
// runaway search. Keep timeout handling and process cleanup in Pi's native tools.

import {acquirePiShellLease,parsePiShellLease,PI_SHELL_LEASE_ENV,piShellLeaseAbortError} from './piShellLease.js';

const DEFAULT_SHELL_TIMEOUT_SECONDS = 120;
const SHELL_TOOLS = new Set(['bash', 'powershell']);
const GUIDELINE_MARKER = 'Default shell timeouts and search scope are enforced for this session:';

export default function piShellTimeoutExtension(pi:any){
  const leaseRequired=Boolean(process.env[PI_SHELL_LEASE_ENV]?.trim());
  const lease=parsePiShellLease(process.env[PI_SHELL_LEASE_ENV]);
  let leaseError='本地子代理命令调度尚未就绪';
  if(leaseRequired){
    // Wrap at execute(), never at tool_call(): Pi preflights sibling calls in a
    // batch serially before executing them concurrently, so waiting there would
    // deadlock a batch of shell calls. The native Pi definition still performs
    // shell resolution, env, timeout, output truncation, exit code and abort.
    pi.on('session_start',async(_event:any,ctx:any)=>{
      if(!lease){leaseError='本地子代理命令调度配置无效';return;}
      try{
        // Pi's VM loader supplies the import hook only for module code.
        const module=await import(lease.tools);
        const createBash=module?.createBashToolDefinition;
        const createPowerShell=module?.createPowerShellToolDefinition;
        if(typeof createBash!=='function'||typeof createPowerShell!=='function')throw Error('Pi shell tool factories unavailable');
        const settings:any=typeof pi.getSettings==='function'?pi.getSettings():undefined;
        const cwd=typeof ctx?.cwd==='string'&&ctx.cwd?ctx.cwd:process.cwd();
        const definitions=[
          createBash(cwd,{
            ...(typeof settings?.shellCommandPrefix==='string'&&settings.shellCommandPrefix?{commandPrefix:settings.shellCommandPrefix}:{}),
            ...(typeof settings?.shellPath==='string'&&settings.shellPath?{shellPath:settings.shellPath}:{}),
          }),
          createPowerShell(cwd),
        ];
        const builtins=new Set(pi.getAllTools().filter((t:any)=>t.sourceInfo.source==='builtin').map((t:any)=>t.name));
        for(const definition of definitions){
          if(!builtins.has(definition.name))continue;
          if(!SHELL_TOOLS.has(definition?.name)||typeof definition.execute!=='function')throw Error('Pi shell tool definition invalid');
          const native=definition.execute;
          pi.registerTool({
            ...definition,
            async execute(toolCallId:any,params:any,signal:any,onUpdate:any,toolCtx:any){
              if(signal?.aborted)throw piShellLeaseAbortError();
              await acquirePiShellLease(lease,signal);
              if(signal?.aborted)throw piShellLeaseAbortError();
              return native.call(definition,toolCallId,params,signal,onUpdate,toolCtx);
            },
          });
        }
        leaseError='';
      }catch(error){
        leaseError='本地子代理命令调度初始化失败：'+(error instanceof Error?error.message:String(error));
      }
    });
  }
  pi.on('tool_call',(event:any)=>{
    // Only the built-in shell tools have the timeout field; other tools (and
    // extension/custom tools) are left exactly as the model called them.
    if(!SHELL_TOOLS.has(event?.toolName))return;
    if(leaseRequired&&leaseError)return {block:true,reason:leaseError};
    const input=event.input;
    // Guard the shape anyway: a malformed input would only be our problem to
    // fix, never to worsen.
    if(!input||typeof input!=='object'||typeof input.command!=='string')return;
    // Respect explicit values — including explicitly invalid ones (Pi's
    // resolveTimeoutMs rejects those with a clear error, which is better than
    // us guessing what the model meant).
    if(input.timeout!==undefined&&input.timeout!==null)return;
    input.timeout=DEFAULT_SHELL_TIMEOUT_SECONDS;
  });
  // Prompt-layer guidance, appended once per session (before_agent_start fires
  // on every turn; re-pushing identical bullets each turn would grow the
  // system prompt until compaction).
  pi.on('before_agent_start',(event:any)=>{
    const options=event?.systemPromptOptions;
    if(!options)return;
    const guidelines=options.promptGuidelines??(options.promptGuidelines=[]);
    if(guidelines.includes(GUIDELINE_MARKER))return;
    guidelines.push(
      GUIDELINE_MARKER,
      'Search the filesystem with grep/rg limited to an explicit directory; never scan the whole drive.',
      'In WSL, never run bare `find /` — it walks /mnt/* (the mounted Windows drives) and can hang for many minutes. Restrict find to a target root (e.g. `find /usr -name ...`) and prefix it with a shell timeout (e.g. `timeout 30 find ...`).',
      leaseRequired?'Shell commands get a 2-minute default timeout.':'Shell commands get a 2-minute default timeout. For a build, test run or install expected to take longer, pass an explicit larger `timeout` (in seconds) in the tool call.',
    );
  });
}
