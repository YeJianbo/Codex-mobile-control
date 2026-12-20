import {randomUUID} from 'node:crypto';

type CollectionSnapshot={keys:string[];jsons:string[];byKey:Map<string,string>};
type Snapshot={revision:string;json:string;metadata:Record<string,any>;rows:Map<string,CollectionSnapshot>;input?:{graph:symbol;view:string;goals:unknown}};
const collectionKey=(name:string,row:any)=>name==='threads'?row.id:JSON.stringify([row.id,row.path]);

function snapshotCollection(name:string,rows:any[]):CollectionSnapshot{
  const keys:string[]=[],jsons:string[]=[],byKey=new Map<string,string>();
  for(const row of rows){
    const key=collectionKey(name,row),json=JSON.stringify(row);
    keys.push(key);jsons.push(json);byKey.set(key,json);
  }
  return {keys,jsons,byKey};
}
// Fallback for a collection that was not cached when a snapshot was taken
// (collections changed between calls): derive it from the retained
// whole-body JSON instead of a stored row clone. The common path never
// parses, because snapshotCollection cached every row string up front.
function collectionFromJson(json:string,name:string):CollectionSnapshot{
  try{
    const parsed=JSON.parse(json);
    const rows=parsed&&Array.isArray(parsed[name])?parsed[name]:[];
    return snapshotCollection(name,rows);
  }catch{return {keys:[],jsons:[],byKey:new Map()}; }
}

// A missed/expired revision falls back to a complete page, including deletions.
export class SidebarDeltaCache {
  private pages=new Map<string,Snapshot[]>();
  unchanged(scope:string,since:string|undefined,graph:symbol,view:string,goals:unknown):Record<string,any>|undefined{
    const current=this.pages.get(scope)?.at(-1);
    const input=current?.input;
    if(!current||current.revision!==since||!input||input.graph!==graph||input.view!==view||input.goals!==goals)return;
    return {...current.metadata,sidebarRevision:since,sidebarBase:since,sidebarDelta:true,changed:{},removed:{},order:{}};
  }
  remember(scope:string,revision:unknown,graph:symbol,view:string,goals:unknown):void{
    const current=this.pages.get(scope)?.at(-1);
    if(current&&current.revision===revision)current.input={graph,view,goals};
  }
  reply(
    scope:string,
    body:Record<string,any>,
    collections:string[],
    since?:string,
    preserveMissing?:(collection:string,id:string)=>boolean,
  ):Record<string,any>{
    const json=JSON.stringify(body);
    if(json.length>1024*1024)return body;
    let snapshots=this.pages.get(scope)||[];
    let current=snapshots.at(-1);
    const previous=snapshots.find(snapshot=>snapshot.revision===since);
    if(!current||current.json!==json){
      const metadataCopy:Record<string,any>={...body};
      for(const name of collections)delete metadataCopy[name];
      // Deep-clone only the small non-collection metadata. Collection rows
      // are cached below as immutable per-key JSON strings, so the whole
      // body is no longer JSON.parse-cloned into a snapshot and later
      // caller mutation of a row object cannot corrupt the snapshot.
      let metadata:Record<string,any>;
      try{metadata=JSON.parse(JSON.stringify(metadataCopy));}catch{metadata=metadataCopy;}
      const rows=new Map<string,CollectionSnapshot>();
      for(const name of collections)rows.set(name,snapshotCollection(name,Array.isArray(body[name])?body[name]:[]));
      current={revision:randomUUID(),json,metadata,rows};
      snapshots=[...snapshots.slice(-3),current];
    }
    this.pages.delete(scope);this.pages.set(scope,snapshots);
    while(this.pages.size>64)this.pages.delete(this.pages.keys().next().value!);
    if(!previous)return {...body,sidebarRevision:current.revision};
    const changed:Record<string,any[]>={},removed:Record<string,string[]>={},order:Record<string,string[]>={};
    const metadata={...body};
    for(const name of collections){
      delete metadata[name];
      if(previous===current)continue;
      const afterRows:any[]=Array.isArray(body[name])?body[name]:[];
      const before=previous.rows.get(name)??collectionFromJson(previous.json,name);
      const after=current.rows.get(name)??collectionFromJson(current.json,name);
      // Updates come from the current body rows, compared through the
      // cached per-key strings: neither side is re-serialized here.
      const updates:any[]=[];
      for(let i=0;i<afterRows.length;i++)if(before.byKey.get(after.keys[i])!==after.jsons[i])updates.push(afterRows[i]);
      // Do not emit deletions for items whose backing source is refreshing/unavailable.
      const deletions=[...before.byKey.keys()].filter(key=>!after.byKey.has(key)&&!preserveMissing?.(name,key));
      if(updates.length)changed[name]=updates;
      if(deletions.length)removed[name]=deletions;
      if(JSON.stringify([...before.byKey.keys()])!==JSON.stringify(after.keys))order[name]=[...after.keys];
    }
    return {...metadata,sidebarRevision:current.revision,sidebarBase:since,sidebarDelta:true,changed,removed,order};
  }
}
