// Pi's built-in bash/powershell tools accept an optional `timeout` (seconds) but
// have NO default: a model that omits it can hang a session for an hour on a
// runaway `find /` across /mnt/* (seen live: a WSL find scanned Windows drives
// for 21 minutes). Pi itself already owns the hard part — on expiry it kills
// the child process tree (taskkill /F /T on Windows) and reports "Command
// timed out after N seconds" — so this extension only supplies the missing
// default at the `tool_call` boundary instead of reimplementing kill logic.
//
// Long builds/tests are NOT silently truncated: an explicit model-provided
// timeout is passed through untouched, and the prompt guideline below asks the
// model to give a larger explicit timeout for commands expected to run long.

const DEFAULT_SHELL_TIMEOUT_SECONDS = 120;
const SHELL_TOOLS = new Set(['bash', 'powershell']);
const GUIDELINE_MARKER = 'Default shell timeouts and search scope are enforced for this session:';

export default function piShellTimeoutExtension(pi:any){
  pi.on('tool_call',(event:any)=>{
    // Only the built-in shell tools have the timeout field; other tools (and
    // extension/custom tools) are left exactly as the model called them.
    if(!SHELL_TOOLS.has(event?.toolName))return;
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
      'Shell commands get a 2-minute default timeout. For a build, test run or install expected to take longer, pass an explicit larger `timeout` (in seconds) in the tool call.',
    );
  });
}
