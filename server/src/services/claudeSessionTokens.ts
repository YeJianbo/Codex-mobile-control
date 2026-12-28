import {existsSync,readdirSync,statSync} from 'node:fs';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Token usage and the model actually served for a Claude Code session, read
 * from its transcript (`~/.claude/projects/<project>/<sessionId>.jsonl`).
 * Desktop turns run inside the desktop CLI, so the gateway's ACP runner never
 * sees their usage events; the transcript is the durable source instead.
 */
export type ClaudeTranscriptTokens={input:number;cached:number;output:number;reasoning:number;total:number;
  last:number|null;context:number|null;contextWindow:number|null};
export type ClaudeTranscriptSummary={model:string|null;tokens:ClaudeTranscriptTokens|null};

const home=()=>process.env.CLAUDE_CONFIG_DIR||path.join(os.homedir(),'.claude');
const files=new Map<string,string>();
function locate(cliSessionId:string):string|null{
  if(!/^[A-Za-z0-9_-]{8,100}$/.test(cliSessionId))return null;
  const cached=files.get(cliSessionId);
  if(cached&&existsSync(cached))return cached;
  const root=path.join(home(),'projects');
  let dirs:string[];
  try{dirs=readdirSync(root);}catch{return null;}
  let found:string|null=null,latest=0;
  for(const dir of dirs){
    const file=path.join(root,dir,`${cliSessionId}.jsonl`);
    let stat;try{stat=statSync(file);}catch{continue;}
    if(stat.mtimeMs>=latest){found=file;latest=stat.mtimeMs;}
  }
  if(found){files.set(cliSessionId,found);if(files.size>128)files.delete(files.keys().next().value!);}
  return found;
}

const metric=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;

export function parseClaudeTranscript(lines:string[]):ClaudeTranscriptSummary|null{
  let input=0,cached=0,output=0,reasoning=0,lastContext:number|null=null,model:string|null=null;
  const seen=new Set<string>();
  for(const line of lines){
    if(!line.trim())continue;
    let row:any;
    try{row=JSON.parse(line);}catch{continue;}
    if(row?.type!=='assistant'||row.isSidechain===true)continue;
    const message=row.message;
    const usage=message?.usage;
    const name=typeof message?.model==='string'?message.model:'';
    if(!usage||!name||name==='<synthetic>')continue;
    // A single API response is written once per content block with the same
    // usage object; dedupe on the response id so multi-block tool calls are
    // not counted several times.
    const key=typeof message.id==='string'&&message.id?message.id:typeof row.uuid==='string'?row.uuid:'';
    if(key){if(seen.has(key))continue;seen.add(key);}
    const rawInput=metric(usage.input_tokens),stepOutput=metric(usage.output_tokens);
    if(rawInput===null||stepOutput===null)continue;
    const stepCacheRead=metric(usage.cache_read_input_tokens)??0;
    const stepCacheCreate=metric(usage.cache_creation_input_tokens)??0;
    // Cache reads/writes are part of the prompt, matching the gateway's
    // cache-in-input accounting for Claude and the phone's hit-rate base.
    const stepInput=rawInput+stepCacheRead+stepCacheCreate;
    input+=stepInput;cached+=stepCacheRead;output+=stepOutput;
    reasoning+=metric(usage.output_tokens_details?.thinking_tokens)??0;
    // Context occupancy is the latest main-chain request: its full prompt plus
    // the response that now sits in the window.
    lastContext=stepInput+stepOutput;
    model=name;
  }
  if(!model)return null;
  if(lastContext===null)return {model,tokens:null};
  return {model,tokens:{input,cached,output,reasoning,total:input+output,
    last:lastContext,context:lastContext,contextWindow:null}};
}

const reads=new Map<string,{signature:string;value:ClaudeTranscriptSummary|null}>();

export async function readClaudeTranscriptSummary(cliSessionId:string):Promise<ClaudeTranscriptSummary|null>{
  const file=locate(cliSessionId);
  if(!file)return null;
  let stat;try{stat=await fs.stat(file);}catch{return null;}
  const signature=`${stat.size}:${stat.mtimeMs}`;
  const hit=reads.get(file);
  if(hit&&hit.signature===signature)return hit.value;
  let raw:string;
  try{raw=await fs.readFile(file,'utf8');}catch{return null;}
  const value=parseClaudeTranscript(raw.split('\n'));
  reads.set(file,{signature,value});
  if(reads.size>32)reads.delete(reads.keys().next().value!);
  return value;
}
