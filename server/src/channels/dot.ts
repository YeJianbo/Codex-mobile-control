import path from 'node:path';
import type {ChannelStore} from './store.js';
import type {ChannelWorkItem} from './types.js';

/** One comparable form for configured scope and platform/project paths. */
export function normalizeProjectPath(value:string){
  const resolved=path.resolve(value).replace(/\\/g,'/').replace(/\/+$/,'');
  return process.platform==='win32'?resolved.toLowerCase():resolved;
}

/**
 * The account's authorized project scope. `projectPath` is the existing
 * single-project setting; an explicit `projectPaths` list (written only by a
 * console action) enables several. No setting means no scope, not "all".
 */
export function channelProjectScope(store:Pick<ChannelStore,'privateValue'>,accountId:string):string[]{
  const explicit=store.privateValue<string[]>(accountId,'projectPaths');
  const single=store.privateValue<string>(accountId,'projectPath');
  const values=Array.isArray(explicit)&&explicit.length?explicit:single?[single]:[];
  return [...new Set(values.filter(value=>typeof value==='string'&&value.trim()).map(normalizeProjectPath))];
}

export function inProjectScope(scope:string[],projectPath:string|undefined){
  return !!projectPath&&scope.includes(normalizeProjectPath(projectPath));
}

/** Saved workflows that can actually be started by this account scope. */
export function startableWorkflowItems(rows:unknown[],scope:string[]):ChannelWorkItem[]{
  return (Array.isArray(rows)?rows:[]).flatMap(raw=>{
    const row=raw as {id?:unknown;title?:unknown;projectPath?:unknown;definition?:{steps?:unknown}}|null;
    const id=typeof row?.id==='string'?row.id:'',projectPath=typeof row?.projectPath==='string'?row.projectPath:'';
    const steps=Array.isArray(row?.definition?.steps)?row.definition.steps.length:0;
    if(!id||!projectPath||!steps||!inProjectScope(scope,projectPath))return [];
    return [{id,title:typeof row?.title==='string'&&row.title.trim()?row.title:'未命名工作流',state:'可启动',projectPath,kind:'workflow' as const}];
  });
}

/** The start API returns the run view; a success without its real id is not a start. */
export function startedRunId(value:unknown){
  const id=(value as {id?:unknown}|null)?.id;
  if(typeof id!=='string'||!id.trim())throw Error('工作流启动未返回运行编号');
  return id;
}
