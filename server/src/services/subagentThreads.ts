import type {ThreadRecord} from '../types.js';
import type {CodexGoal} from './codexGoals.js';

// Extract display metadata only; the source can also contain internal prompts.
export function subagentMetadata(row:Record<string,unknown>):ThreadRecord['subagent'] {
  let source:unknown=row.source;
  if(typeof source==='string')try{source=JSON.parse(source);}catch{}
  const agent=source&&typeof source==='object'?((source as any).subagent??(source as any).subAgent):undefined;
  const spawn=agent&&typeof agent==='object'?agent.thread_spawn??agent.threadSpawn:undefined;
  if(!agent&&row.thread_source!=='subagent'&&source!=='subagent')return undefined;
  const clean=(value:unknown,max=128)=>typeof value==='string'?value.replace(/[\x00-\x1f]/g,'').trim().slice(0,max):undefined;
  const parent=clean(spawn?.parent_thread_id??spawn?.parentThreadId,256);
  const task=clean(row.agent_path??row.agentPath??spawn?.agent_path??spawn?.agentPath)?.split('/').filter(Boolean).at(-1);
  return {
    ...(parent?{parentThreadId:parent}:{}),
    nickname:clean(row.agent_nickname??row.agentNickname??spawn?.agent_nickname??spawn?.agentNickname),
    role:clean(row.agent_role??row.agentRole??spawn?.agent_role??spawn?.agentRole,64),
    task,
  };
}

export type ParentDelegation = {mode:'auto'|'explicit'|'worker';model?:string};

export function codexParentDelegation(row:Record<string,unknown>|undefined):ParentDelegation {
  if(!row)return {mode:'explicit'};
  if(subagentMetadata(row))return {mode:'worker'};
  const model=typeof row.model==='string'?row.model:undefined;
  return {model,mode:model&&/^gpt-\d+(?:\.\d+)*-astra$/i.test(model)?'auto':'explicit'};
}

// Page main conversations, then retain their entire agent tree. Agents should
// neither displace their parent from a page nor disappear on a selected retry.
function familyRoot(row:ThreadRecord,byId:Map<string,ThreadRecord>):string {
  const seen=new Set<string>();
  while(row.subagent?.parentThreadId&&byId.has(row.subagent.parentThreadId)){
    if(seen.has(row.id))return [...seen].sort()[0];
    seen.add(row.id);row=byId.get(row.subagent.parentThreadId)!;
  }
  return row.id;
}
export function subagentThreadScope(rows:ThreadRecord[],matches:(row:ThreadRecord)=>boolean){
  const byId=new Map(rows.map(row=>[row.id,row]));
  const selected=new Set(rows.filter(matches).map(row=>familyRoot(row,byId)));
  return rows.filter(row=>selected.has(familyRoot(row,byId)));
}
// Refresh a stable-sized prefix instead of offset paging a list whose recency
// changes while a turn runs. Selected/pinned entries do not consume the page.
export function sidebarPage<T>(rows:T[],limit:number|undefined,keep:(row:T)=>boolean=()=>false){
  if(limit===undefined)return {rows,hasMore:false};
  const ordinary=rows.filter(row=>!keep(row));
  const visible=new Set(ordinary.slice(0,limit));
  return {rows:rows.filter(row=>keep(row)||visible.has(row)),hasMore:ordinary.length>limit};
}
export function subagentSidebarPage(rows:ThreadRecord[],limit:number|undefined,keep:(row:ThreadRecord)=>boolean){
  if(limit===undefined)return {rows,hasMore:false};
  let hasSubagent=false;
  for(const row of rows){if(row.subagent){hasSubagent=true;break;}}
  if(!hasSubagent)return sidebarPage(rows,limit,keep);
  const byId=new Map(rows.map(row=>[row.id,row]));
  const root=(row:ThreadRecord)=>familyRoot(row,byId);
  const families=new Map<string,ThreadRecord[]>();
  for(const row of rows){const id=root(row);const family=families.get(id)??[];family.push(row);families.set(id,family);}
  const selected=new Set([...families].filter(([,family])=>family.some(keep)).map(([id])=>id));
  const ordinary=[...families.keys()].filter(id=>!selected.has(id));
  for(const id of ordinary.slice(0,limit))selected.add(id);
  return {rows:rows.filter(row=>selected.has(root(row))),hasMore:ordinary.length>limit};
}

/** A child is live while its harness reports a turn or an active goal. */
export function subagentActive(thread:Pick<ThreadRecord,'status'>,goal?:CodexGoal|undefined){
  return thread.status==='running'||goal?.status==='active';
}
export function subagentHistoryPageSize(value?:number|string){
  const parsed=Number(value);
  return Number.isFinite(parsed)?Math.min(200,Math.max(1,Math.trunc(parsed))):20;
}
/**
 * Finished agents are a separate, cursor-paged collection: a sidebar refresh
 * must not ferry thousands of archived children, and the user opens history
 * deliberately. Rows are unique by id and sorted by (updatedAt, id) descending,
 * so two children written in the same second still get a stable order and the
 * cursor continues exactly after the last returned row.
 */
export function subagentHistoryPage(rows:ThreadRecord[],options:{goalOf?:(id:string)=>CodexGoal|undefined;parentId?:string;limit?:number;cursor?:string}={}){
  const parentId=options.parentId;
  const goalOf=options.goalOf??(()=>undefined);
  const limit=subagentHistoryPageSize(options.limit);
  const cursor=decodeSubagentHistoryCursor(options.cursor);
  const inSubtree=parentId?subagentSubtreeFilter(rows,parentId):undefined;
  const sorted=rows
    .filter(row=>row.subagent&&!subagentActive(row,goalOf(row.id)))
    .filter(row=>!parentId||inSubtree!(row.id))
    .sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)||b.id.localeCompare(a.id));
  const from=cursor?sorted.findIndex(row=>subagentHistoryCursorKey(row)<subagentHistoryCursorKey(cursor)):0;
  const page=from<0?[]:sorted.slice(from,from+limit);
  const last=page.at(-1);
  return {
    threads:page,
    total:sorted.length,
    hasMore:Boolean(last)&&from+limit<sorted.length,
    nextCursor:last?encodeSubagentHistoryCursor(last):undefined,
  };
}
/**
 * Which conversations still have finished agents, without shipping those
 * agents. `visible` limits the per-conversation counters to conversations the
 * client actually holds (counts still cover each one's whole subtree), so a
 * 5,000-child archive cannot bloat this summary; the total stays global.
 */
export function subagentHistoryFamilies(rows:ThreadRecord[],goalOf:(id:string)=>CodexGoal|undefined,visible?:Set<string>){
  const byId=new Map(rows.map(row=>[row.id,row]));
  const byParent:Record<string,number>={};
  let count=0;
  for(const row of rows){
    if(!row.subagent||subagentActive(row,goalOf(row.id)))continue;
    count++;
    const seen=new Set<string>([row.id]);
    let parentId=row.subagent.parentThreadId;
    let recorded=false;
    while(parentId&&!seen.has(parentId)){
      seen.add(parentId);
      if(!visible||visible.has(parentId)){
        byParent[parentId]=(byParent[parentId]??0)+1;
        recorded=true;
      }else if(recorded)break;
      parentId=byId.get(parentId)?.subagent?.parentThreadId;
    }
  }
  return {count,byParent};
}
function subagentHistoryCursorKey(cursor:{updatedAt:string;id:string}){return `${cursor.updatedAt}\u0000${cursor.id}`;}
export function encodeSubagentHistoryCursor(row:Pick<ThreadRecord,'id'|'updatedAt'>){
  return Buffer.from(JSON.stringify([row.updatedAt,row.id]),'utf8').toString('base64url');
}
export function decodeSubagentHistoryCursor(value?:string):{updatedAt:string;id:string}|undefined{
  if(!value)return undefined;
  try{
    const parsed=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
    if(!Array.isArray(parsed)||parsed.length!==2||typeof parsed[0]!=='string'||typeof parsed[1]!=='string')throw Error('bad cursor');
    return {updatedAt:parsed[0],id:parsed[1]};
  }catch{throw Object.assign(Error('子代理历史游标无效'),{statusCode:400});}
}
/** Descendants of parentId, computed on the full set so a child whose own
 * parent sits on another history page still belongs to the conversation. */
function subagentSubtreeFilter(rows:ThreadRecord[],parentId:string){
  const children=new Map<string,string[]>();
  for(const row of rows){
    const pid=row.subagent?.parentThreadId;
    if(!pid)continue;
    const list=children.get(pid)??[];
    list.push(row.id);children.set(pid,list);
  }
  const members=new Set<string>(),pending=[parentId];
  while(pending.length){
    const id=pending.pop()!;
    for(const child of children.get(id)??[]){
      if(members.has(child))continue;
      members.add(child);pending.push(child);
    }
  }
  return (id:string)=>members.has(id);
}
/**
 * Sidebar scope for `subagents=running`: keep the ordinary roots the caller
 * asked for, pinned/selected threads, every running child and the ancestors a
 * running child needs to be attached to its conversation. Finished children
 * and sibling branches of an otherwise idle family stay out of the first
 * screen.
 */
export function runningSubagentScope(rows:ThreadRecord[],options:{
  ordinary:(row:ThreadRecord)=>boolean;
  keep:(row:ThreadRecord)=>boolean;
  goalOf:(id:string)=>CodexGoal|undefined;
  hidden?:(id:string)=>boolean;
}){
  const byId=new Map(rows.map(row=>[row.id,row]));
  const retained=new Set<string>();
  const retainAncestors=(row:ThreadRecord)=>{
    const seen=new Set<string>([row.id]);
    let current=row;
    while(current.subagent?.parentThreadId&&!seen.has(current.subagent.parentThreadId)){
      const parent=byId.get(current.subagent.parentThreadId);
      if(!parent)break;
      seen.add(parent.id);
      retained.add(parent.id);
      current=parent;
    }
  };
  for(const row of rows){
    if(row.subagent){
      if(subagentActive(row,options.goalOf(row.id))){retained.add(row.id);retainAncestors(row);}
      continue;
    }
    if(options.ordinary(row)||options.keep(row))retained.add(row.id);
  }
  // A selected child (deep link, notification, open conversation) takes its
  // own ancestor chain instead of its whole sibling subtree.
  for(const row of rows){
    if(row.subagent&&options.keep(row)){retained.add(row.id);retainAncestors(row);}
  }
  return rows.filter(row=>retained.has(row.id)&&!options.hidden?.(row.id));
}
/**
 * Page the running-only scope. A root whose conversation still has a live
 * child is required and does not consume a slot, so a long-idle parent cannot
 * push its running child out of the first screen.
 */
export function runningSubagentPage(rows:ThreadRecord[],limit:number|undefined,keep:(row:ThreadRecord)=>boolean){
  if(limit===undefined)return {rows,hasMore:false};
  const byId=new Map(rows.map(row=>[row.id,row]));
  const rootOf=(row:ThreadRecord)=>familyRoot(row,byId);
  const order:string[]=[],seen=new Set<string>(),required=new Set<string>();
  for(const row of rows){
    const id=rootOf(row);
    if(!seen.has(id)){seen.add(id);order.push(id);}
    if(row.subagent||keep(row))required.add(id);
  }
  const ordinary=order.filter(id=>!required.has(id));
  const selected=new Set([...required,...ordinary.slice(0,limit)]);
  return {rows:rows.filter(row=>selected.has(rootOf(row))),hasMore:ordinary.length>limit};
}
