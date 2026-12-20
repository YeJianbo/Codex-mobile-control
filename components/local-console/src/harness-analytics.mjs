import {usageWorkerOptions} from './usage-reader.mjs';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {createZstdDecompress} from 'node:zlib';
import {DatabaseSync} from 'node:sqlite';
import {calendarRange,classifyTool} from './analytics-core.mjs';
import {skillReadRequests} from './skill-analytics.mjs';
import {fields,first,stepTime} from './agy-protobuf.mjs';
import {localDate} from './usage-dates.mjs';
import {readUsageProjection,usageReaderInstalled} from './usage-reader.mjs';
import {tokenSpeedStats} from './token-speed.mjs';
import {requestRecord} from './request-records.mjs';
import {openCodeV2ContentSql} from './opencode-usage.mjs';
import {scanDeepSeekLines} from './harness-usage.mjs';
import {setImmediate as yieldWork} from 'node:timers/promises';
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';

export const ACTIVITY_SOURCES=['agy','claude','zcode','grok','hermes','deepseek','opencode','pi','research'];
const time=value=>{const n=typeof value==='string'?Date.parse(value):value;return Number.isFinite(n)&&n>0?(n<1e11?n*1000:n):null;};
const json=value=>{try{return typeof value==='string'?JSON.parse(value):value;}catch{return null;}};
const text=value=>typeof value==='string'?value.slice(0,200):'';
function category(name){
  if(/^(write|edit|multiedit|apply_patch|Write|Edit|MultiEdit)$/.test(name))return 'write';
  if(/^(read|glob|grep|list|webfetch|websearch|Read|Glob|Grep|WebFetch|WebSearch)$/.test(name))return 'read';
  if(/^(bash|Bash|shell|terminal)$/.test(name))return 'command';
  return classifyTool(name);
}
function skills(name,input){
  const canonical=/^(Read|read)$/.test(name)?'read_file':/^(Bash|bash)$/.test(name)?'shell':name;
  if(canonical==='read_file'&&input&&typeof input==='object')input={...input,path:input.path||input.file_path||input.filePath||input.target_file};
  return skillReadRequests({name:canonical,input});
}
function walk(root,accept,depth=0){
  if(depth>8||!fs.existsSync(root))return [];
  return fs.readdirSync(root,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(root,e.name),accept,depth+1):e.isFile()&&accept(e.name)?[path.join(root,e.name)]:[]);
}
function stamp(file){return [file,file+'-wal'].map(f=>{try{const s=fs.statSync(f);return [s.size,s.mtimeMs,s.ctimeMs];}catch{return null;}});}
const sourceSignature=(source,file)=>JSON.stringify(source==='opencode'?['v2-content-1',stamp(file)]:stamp(file));
async function lines(file,visit){
  if(file.endsWith('.zstd')){
    await scanDeepSeekLines(file,line=>{if(line.length<=1024*1024){const row=json(line);if(row)visit(row);}});
    return;
  }
  const stream=fs.createReadStream(file),decoder=file.endsWith('.zst')?createZstdDecompress():null;
  const input=decoder?stream.pipe(decoder):stream;
  if(decoder)stream.on('error',error=>decoder.destroy(error));
  const reader=readline.createInterface({input,crlfDelay:Infinity});
  try{for await(const line of reader){if(line.length>1024*1024)continue;const r=json(line);if(r)visit(r);}}finally{reader.close();decoder?.destroy();stream.destroy();}
}

/** Runs only in the existing statistics worker. Retains tool metadata, never arguments or output. */
export class HarnessAnalytics{
  refreshRequested=new Set();
  aggregating=new Map();
  constructor(directory,{home=process.env.USERPROFILE||'',environment=process.env}={}){this.directory=directory;this.home=home;this.environment=environment;this.checked=new Map();this.reading=new Map();}
  database(){
    if(!this.db){fs.mkdirSync(this.directory,{recursive:true});this.db=new DatabaseSync(path.join(this.directory,'harness-activity.sqlite'));this.db.exec(`PRAGMA journal_mode=WAL;PRAGMA busy_timeout=1000;PRAGMA cache_size=-32768;
      CREATE TABLE IF NOT EXISTS files(source TEXT,file TEXT,signature TEXT,PRIMARY KEY(source,file));
      CREATE TABLE IF NOT EXISTS calls(source TEXT,file TEXT,id TEXT,session TEXT,time REAL,name TEXT,category TEXT,skills TEXT,PRIMARY KEY(source,file,id));
      CREATE INDEX IF NOT EXISTS calls_source_time ON calls(source,time);
      CREATE TABLE IF NOT EXISTS activity_state(source TEXT PRIMARY KEY,version INTEGER NOT NULL);`);}
    return this.db;
  }
  sources(source){
    const h=this.home,e=this.environment;
    if(source==='claude')return walk(path.join(e.CLAUDE_CONFIG_DIR||path.join(h,'.claude'),'projects'),n=>n.endsWith('.jsonl'));
    if(source==='pi'){const dir=e.PI_CODING_AGENT_DIR||path.join(h,'.pi','agent'),configured=json(fs.existsSync(path.join(dir,'settings.json'))?fs.readFileSync(path.join(dir,'settings.json'),'utf8'):'');return walk(configured?.sessionDir?path.resolve(dir,configured.sessionDir):path.join(dir,'sessions'),n=>n.endsWith('.jsonl'));}
    if(source==='zcode')return [path.join(e.ZCODE_STORAGE_DIR||path.join(e.ZCODE_DATA_BASE_DIR||h,'.zcode','cli'),'db','db.sqlite')].filter(fs.existsSync);
    if(source==='opencode')return [path.join(e.XDG_DATA_HOME||path.join(h,'.local','share'),'opencode','opencode.db')].filter(fs.existsSync);
    if(source==='hermes')return [path.join(e.HERMES_HOME||path.join(e.LOCALAPPDATA||path.join(h,'AppData','Local'),'hermes'),'state.db')].filter(fs.existsSync);
    if(source==='agy')return ['antigravity','antigravity-cli'].flatMap(n=>walk(path.join(h,'.gemini',n,'conversations'),f=>f.endsWith('.db')));
    if(source==='grok')return walk(path.join(h,'.grok','sessions'),n=>n==='events.jsonl');
    if(source==='deepseek'){const files=walk(path.join(e.DSH_HOME||path.join(h,'.dsh'),'sessions'),n=>/\.jsonl(?:\.zstd?)?$/.test(n));const selected=new Map();for(const file of files){const key=file.replace(/\.zstd?$/,'');if(!selected.has(key)||file.endsWith('.jsonl'))selected.set(key,file);}return [...selected.values()];}
    if(source==='research'){const root=e.AA_DATA_DIR||'D:\\codex\\project\\2026-10-08\\task\\autoacademic-rewrite\\data-v07-scientific',disciplines=path.join(root,'disciplines');return [path.join(root,'agent','agent.sqlite'),...(fs.existsSync(disciplines)?fs.readdirSync(disciplines,{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>path.join(disciplines,d.name,'agent','agent.sqlite')):[])].filter(fs.existsSync);}
    return [];
  }
  async parse(source,file){
    const calls=new Map();
    const add=(id,session,at,name,input)=>{at=time(at);name=text(name);if(!id||!at||!name)return;calls.set(String(id),{id:String(id),session:String(session||file),time:at,name,category:category(name),skills:skills(name,input)});};
    if(['zcode','opencode','hermes','agy','research'].includes(source)){
      const db=new DatabaseSync(file,{readOnly:true});
      try{
        db.exec('PRAGMA query_only=ON;PRAGMA busy_timeout=250;BEGIN');
        if(['zcode','opencode'].includes(source)){
          const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
          const legacyTools=new Set();
          // SQL projects only tool input; large tool outputs never enter the worker heap.
          if(tables.has('part')&&tables.has('session'))for(const r of db.prepare(`SELECT p.id,${source==='opencode'?'p.message_id':'NULL'} message_id,p.session_id,p.time_created,json_extract(p.data,'$.tool') name,
            json_extract(p.data,'$.state.input') input,json_extract(p.data,'$.state.time.start') started,s.time_created session_created
            FROM part p JOIN session s ON s.id=p.session_id WHERE json_valid(p.data) AND json_extract(p.data,'$.type')='tool'`).iterate()){
            const at=time(r.started)||time(r.time_created);if(at<time(r.session_created))continue;
            legacyTools.add(r.message_id);
            add(r.id,r.session_id,at,r.name,json(r.input));
          }
          if(source==='opencode'&&tables.has('session_message')&&tables.has('session_v2')){
            for(const r of db.prepare(`SELECT p.message_id,p.session_id,p.ordinal,json_extract(p.data,'$.id') id,
              json_extract(p.data,'$.name') name,json_extract(p.data,'$.state.input') input,
              json_extract(p.data,'$.time.created') started,m.time_created,s.time_created session_created
              FROM (${openCodeV2ContentSql(tables)}) p JOIN session_message m ON m.id=p.message_id
              JOIN session_v2 s ON s.id=p.session_id
              WHERE json_valid(p.data) AND json_extract(p.data,'$.type')='tool'`).iterate()){
              if(legacyTools.has(r.message_id))continue;
              const at=time(r.started)||time(r.time_created);if(at<time(r.session_created))continue;
              add('v2:'+r.message_id+':'+(r.id??r.ordinal),r.session_id,at,r.name,json(r.input));
            }
          }
        }else if(source==='hermes'){
          for(const r of db.prepare("SELECT id,session_id,timestamp,tool_calls FROM messages WHERE role='assistant' AND tool_calls IS NOT NULL").iterate()){
            const items=json(r.tool_calls);if(Array.isArray(items))items.forEach((t,i)=>add(t.id||r.id+':'+i,r.session_id,r.timestamp,t.function?.name||t.name,json(t.function?.arguments??t.arguments)));
          }
        }else if(source==='agy'){
          let processed=0;
          for(const r of db.prepare('SELECT idx,metadata,step_payload FROM steps WHERE step_type=15 AND length(step_payload)<=16777216').iterate()){
            if(++processed%256===0)await yieldWork();
            try{const outer=fields(r.step_payload),body=first(outer,20);if(!Buffer.isBuffer(body))continue;
              const header=first(outer,5),created=Buffer.isBuffer(header)?first(fields(header),1):null;
              const at=Buffer.isBuffer(created)?Number(first(fields(created),1)||0)*1000:r.metadata?stepTime(r.metadata):null;
              (fields(body).get(7)||[]).forEach((t,i)=>{if(!Buffer.isBuffer(t))return;const f=fields(t);add(String(first(f,1)||r.idx+':'+i),path.basename(file,'.db'),at,String(first(f,2)||''),json(String(first(f,3)||'')));});
            }catch{/* A partial native trajectory is retried on its next file change. */}
          }
        }else{
          for(const r of db.prepare("SELECT seq,session_id,created,payload FROM agent_events WHERE kind IN ('tool.started','tool_call','tool_start') AND length(payload)<=1048576").iterate()){
            const v=json(r.payload);if(v)add(v.callId||r.seq,r.session_id,r.created,v.name||v.tool||v.title,v.input||v.arguments);
          }
        }
      }finally{db.close();}
    }else if(source==='deepseek'){
      let header,inherited=false;
      await lines(file,r=>{
        if(!header){header=r;if(header.type!=='session'||header.version!==4)throw Error('DSH 会话格式不受支持');inherited=!!header.isSeeded;return;}
        if(inherited){if(r.type==='session/end-seed'&&r.data?.inherited===true)inherited=false;return;}
        const d=r.data||{};
        if(r.type==='tool/call')add(d.callId,header.id||file,r.time,d.name,json(d.arguments));
        if(['assistant/message','assistant/attempt'].includes(r.type))for(const [i,t] of (d.message?.toolCalls||d.message?.tool_calls||[]).entries())add(t.id||r.seq+':'+i,header.id||file,r.time,t.name||t.function?.name,json(t.arguments||t.function?.arguments));
      });
      if(inherited)throw Error('DSH 继承边界尚未写入');
    }else{
      await lines(file,r=>{
        if(source==='claude'&&r.type==='assistant')for(const t of r.message?.content||[])if(t.type==='tool_use')add(t.id,r.sessionId,r.timestamp,t.name,t.input);
        if(source==='pi'&&r.type==='message'&&r.message?.role==='assistant')for(const t of r.message.content||[])if(t.type==='toolCall')add(t.id,r.sessionId||file,r.timestamp,t.name,t.arguments);
        if(source==='grok'&&['tool_call','tool_started','tool.started','tool_call_started'].includes(r.type)){const t=r.tool_call||r;add(t.id||r.call_id,r.session_id||file,r.ts||r.timestamp,t.name||r.tool_name,t.arguments||t.input);}
      });
    }
    return [...calls.values()];
  }
  async activity(source,range,bounds){
    if(!ACTIVITY_SOURCES.includes(source))throw Error('统计来源无效');
    let read=this.reading.get(source);
    // An index built by an earlier process is still valid; restore it instead of
    // forcing another full walk after every restart.
    const previous=this.checked.get(source)||this.restore(source);
    // The refresh endpoint also serves speed-only views. Defer transcript
    // work until the first activity read, then share it across ranges/views.
    const refresh=this.refreshRequested.has(source);
    const stale=refresh||!previous||Date.now()-previous.at>=60000;
    if(!read&&stale){
      // A transcript walk over every history file costs seconds. Serve the rows
      // already indexed and refresh in the background; only a source that has
      // never been read has to block, because it has nothing to show yet.
      const work=(previous?this.startScan(source):this.scan(source)).finally(()=>this.reading.delete(source));
      this.reading.set(source,work);
      read=work;
      if(previous&&!refresh)work.catch(()=>{});
    }
    if(read&&(!previous||refresh)){
      await read;
      this.refreshRequested.delete(source);
    }
    const indexed=this.checked.get(source)?.coverage;
    if(!indexed)throw Error('统计来源尚未建立索引');
    const db=this.database(),coverage=indexed;
    const now=Date.now(),{since,until}=calendarRange(range,now,bounds);
    // The connection-wide PRAGMA data_version / total_changes() also moved when
    // another source was written, recomputing unchanged aggregates on every
    // unrelated refresh. scan() now bumps a per-source version exactly when
    // this source's indexed calls really changed, so unrelated writes keep the
    // cache while real additions, modifications and deletions invalidate at once.
    const version=db.prepare('SELECT version FROM activity_state WHERE source=?');
    const marker=version.get(source)?.version??0;
    const summaries=this.summaries??=new Map();
    const key=JSON.stringify([source,range,since,range==='custom'?bounds.to:null,new Date(now).setHours(0,0,0,0),marker]);
    const cached=summaries.get(key);
    if(cached&&now-cached.at<300000)return coverage===cached.coverage?cached.result:{...cached.result,coverage};
    const pending=this.aggregating.get(key);
    if(pending)return pending;
    const work=this.aggregate(source,since,until,coverage,marker).then(result=>{
      // A background scanner may have committed while the pipe was busy.
      // Never evict a newer result or publish this one under a different version.
      if((version.get(source)?.version??0)===marker){
        for(const [name,item] of summaries)if(item.source===source&&item.marker!==marker)summaries.delete(name);
        summaries.set(key,{at:now,result,source,marker,coverage});
        if(summaries.size>24)summaries.delete(summaries.keys().next().value);
      }
      return result;
    }).catch(error=>{
      // Installed gateway but the projection failed: never fall back to a
      // JS re-scan here, and never fake an empty result. A cache entry for
      // this exact version describes the same rows, so it may still answer.
      if(cached&&cached.marker===marker)return coverage===cached.coverage?cached.result:{...cached.result,coverage};
      throw error;
    }).finally(()=>this.aggregating.delete(key));
    this.aggregating.set(key,work);
    return work;
  }
  async aggregate(source,since,until,coverage,marker){
    const db=this.database();
    const starts=[];
    for(const day=new Date(since);day.getTime()<=until&&starts.length<=4096;day.setHours(24,0,0,0))starts.push(day.getTime());
    if(usageReaderInstalled&&starts.length&&starts.length<=4096){
      const file=path.join(this.directory,'harness-activity.sqlite');
      const page=await readUsageProjection('activity',{file,source,since,until,starts}).catch(()=>undefined);
      const valid=page&&Array.isArray(page.days)&&page.days.length===starts.length&&page.totals&&typeof page.totals==='object'&&Number.isFinite(page.totals.toolCalls)&&Array.isArray(page.tools)&&page.skills&&typeof page.skills==='object';
      if(!valid)throw Error(`工具活动投影不可用: ${source}`);
      // A page version newer than `marker` means a scan committed while the
      // pipe was busy. It is still one consistent snapshot; activity()
      // re-checks the version before caching, so a mismatched version is
      // returned but never published under this marker. On failure the
      // caller keeps a same-version cache entry or surfaces the error —
      // a busy native reader must not trigger a JS re-scan of the range.
      const series=[];
      for(const [i,counts] of page.days.entries()){
        if(!counts)continue;
        if(typeof counts!=='object'||Array.isArray(counts))throw Error(`工具活动投影不可用: ${source}`);
        series.push({date:localDate(starts[i]),...counts});
      }
      return {source,since,until,totals:page.totals,tools:page.tools,series,coverage,
        skills:{...page.skills,definition:'可识别的 SKILL.md 读取请求'}};
    }
    // No installed gateway, or a range beyond the projection's 4096-day
    // limit (which the native reader must reject): the JS reader over the
    // indexed calls is the only equivalent path.
    // The time index visits scattered table pages. Keep those pages in
    // SQLite's cache, not hundreds of thousands of row objects in the worker.
    const rows=db.prepare('SELECT session,id,time,name,category,skills FROM calls WHERE source=? AND time>=? AND time<=? ORDER BY time,rowid').iterate(source,since,until);
    function* uniqueCalls(){
      const sessions=new Map();
      for(const row of rows){
        let ids=sessions.get(row.session);
        if(!ids){ids=new Set();sessions.set(row.session,ids);}
        if(ids.has(row.id))continue;
        ids.add(row.id);
        yield row;
      }
    }
    return summarizeCalls(source,uniqueCalls(),{since,until},coverage);
  }
  // Rebuild the in-memory coverage record from the persisted file index.
  restore(source){
    try{
      const rows=this.database().prepare('SELECT COUNT(*) n FROM files WHERE source=?').get(source);
      if(!rows?.n)return null;
      const failed=this.database().prepare("SELECT COUNT(*) n FROM files WHERE source=? AND signature='changed-during-read'").get(source)?.n||0;
      const coverage={available:true,files:rows.n,readableFiles:rows.n,failedFiles:failed};
      const entry={at:0,coverage};
      this.checked.set(source,entry);
      return entry;
    }catch{return null;}
  }
  startScan(source){
    const pending=this.scanPending??=new Map();
    if(pending.has(source))return pending.get(source).promise;
    if(!this.scanWorker){
      const worker=new Worker(new URL(import.meta.url),{...usageWorkerOptions({activityIndex:true,directory:this.directory,home:this.home,environment:this.environment}),execArgv:[],resourceLimits:{maxOldGenerationSizeMb:96}});this.scanWorker=worker;
      worker.on('message',message=>{const read=pending.get(message.source);if(!read)return;pending.delete(message.source);if(message.error)read.reject(Error(message.error));else{this.checked.set(message.source,{at:Date.now(),coverage:message.coverage});read.resolve();}});
      const failed=error=>{if(this.scanWorker!==worker)return;this.scanWorker=null;for(const read of pending.values())read.reject(error);pending.clear();};
      worker.on('error',failed);worker.on('exit',code=>failed(Error('工具索引线程已退出 ('+code+')')));
    }
    let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});pending.set(source,{promise,resolve,reject});this.scanWorker.postMessage(source);return promise;
  }
  async scan(source){
      const db=this.database();
      const bump=db.prepare('INSERT INTO activity_state(source,version) VALUES(?,1) ON CONFLICT(source) DO UPDATE SET version=activity_state.version+1');
      const files=this.sources(source),coverage={available:files.length>0,files:files.length,readableFiles:0,failedFiles:0};
      const put=db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source,file,id) DO UPDATE SET session=excluded.session,time=excluded.time,name=excluded.name,category=excluded.category,skills=excluded.skills WHERE calls.session IS NOT excluded.session OR calls.time IS NOT excluded.time OR calls.name IS NOT excluded.name OR calls.category IS NOT excluded.category OR calls.skills IS NOT excluded.skills');
      const remove=db.prepare('DELETE FROM calls WHERE source=? AND file=? AND id=?');
      const lookup=db.prepare('SELECT signature FROM files WHERE source=? AND file=?');
      let checked=0;
      for(const file of files){if(++checked%32===0)await yieldWork();try{
        const signature=sourceSignature(source,file),old=lookup.get(source,file);
        if(old?.signature!==signature){const calls=await this.parse(source,file),after=sourceSignature(source,file);
          db.exec('BEGIN');try{
            const missing=new Set(db.prepare('SELECT id FROM calls WHERE source=? AND file=?').all(source,file).map(row=>row.id));
            let changed=false;
            for(const r of calls){missing.delete(r.id);if(put.run(source,file,r.id,r.session,r.time,r.name,r.category,JSON.stringify(r.skills)).changes>0)changed=true;}
            for(const id of missing)if(remove.run(source,file,id).changes>0)changed=true;
            db.prepare('INSERT OR REPLACE INTO files VALUES(?,?,?)').run(source,file,after===signature?signature:'changed-during-read');
            // Advance this source's version in the same transaction as the rows
            // it describes, so a re-scan that changed nothing leaves caches alone.
            if(changed)bump.run(source);
            db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}
        }coverage.readableFiles++;
      }catch{coverage.failedFiles++;}}
      this.checked.set(source,{at:Date.now(),coverage});
  }
  close(){this.scanWorker?.terminate();this.db?.close();}
}

if(!isMainThread&&workerData?.activityIndex){
 const analytics=new HarnessAnalytics(workerData.directory,{home:workerData.home,environment:workerData.environment}),queue=[];let running=false,idle;
 parentPort.on('message',source=>{clearTimeout(idle);queue.push(source);if(!running)void run();});
 async function run(){
  running=true;
  while(queue.length){const source=queue.shift();let result;try{await analytics.scan(source);result={source,coverage:analytics.checked.get(source).coverage};}catch(error){result={source,error:error.message};}finally{analytics.db?.close();analytics.db=null;}parentPort.postMessage(result);}
  running=false;idle=setTimeout(()=>{analytics.close();parentPort.close();},200);
 }
}

export function summarizeCalls(source,calls,{since,until},coverage){
  const totals={toolCalls:0,reads:0,writes:0,commands:0,other:0},tools=new Map(),days=new Map(),ranks=new Map(),recent=[],sessions=new Set();
  // Rows arrive time-ordered on the activity path, so one cached calendar day
  // covers almost every row; the bounds check keeps shuffled inputs correct.
  let cachedDay=null,cachedStart=0,cachedEnd=0;
  for(const r of calls){
    if(r.time<since||r.time>until)continue;
    totals.toolCalls++;const key=r.category==='read'?'reads':r.category==='write'?'writes':r.category==='command'?'commands':'other';totals[key]++;
    let tool=tools.get(r.name);if(!tool){tool={name:r.name,category:r.category,count:0};tools.set(r.name,tool);}tool.count++;
    let date;
    if(cachedDay!==null&&r.time>=cachedStart&&r.time<=cachedEnd)date=cachedDay;
    else{date=localDate(r.time);const d=new Date(r.time);cachedStart=new Date(d.getFullYear(),d.getMonth(),d.getDate()).getTime();const next=new Date(cachedStart);next.setDate(next.getDate()+1);cachedEnd=next.getTime()-1;cachedDay=date;}
    let day=days.get(date);if(!day){day={date,reads:0,writes:0,commands:0,other:0};days.set(date,day);}day[key]++;
    for(const name of typeof r.skills==='string'?(r.skills==='[]'||r.skills==='')?[]:json(r.skills)||[]:r.skills||[]){let rank=ranks.get(name);if(!rank){rank={name,reads:0,lastRead:0,sessions:new Set()};ranks.set(name,rank);}rank.reads++;rank.lastRead=Math.max(rank.lastRead,r.time);rank.sessions.add(r.session);sessions.add(r.session);recent.push({name,time:r.time,session:r.session});}
  }
  const ranking=[...ranks.values()].map(r=>({...r,sessions:r.sessions.size})).sort((a,b)=>b.reads-a.reads);
  return {source,since,until,totals,tools:[...tools.values()].sort((a,b)=>b.count-a.count),series:[...days.values()].sort((a,b)=>a.date.localeCompare(b.date)),coverage,
    skills:{totals:{reads:recent.length,skills:ranks.size,sessions:sessions.size},ranking,recent:recent.sort((a,b)=>b.time-a.time).slice(0,100),definition:'可识别的 SKILL.md 读取请求'}};
}

export function harnessSpeed(source,rows,filters={}){
  let pending=0;
  // speedOnly skips the per-row protocol lookup (whose ZCode path re-walks the
  // builtin provider template directories) and pricing quotes — neither feeds
  // token-speed statistics; timing, tokens, status and failure do.
  const records=rows.flatMap((r,i)=>{const v=requestRecord(r,{id:r.usageId||String(i),source,speedOnly:true});if(source==='zcode'&&v.status===null&&!v.failed){pending++;return [];}return [{timestamp:v.time/1000,model:v.model,provider:v.provider||null,outputTokens:v.speedTokens,durationMs:v.durationMs,firstOutputMs:v.firstOutputMs,firstTextMs:v.firstTextMs,tier:v.tier,effort:v.effort,status:v.failed?500:source==='zcode'?v.status:200,errorCode:v.errorCode}];});
  const result=tokenSpeedStats(records,filters);
  return {...result,source:'harness',harness:source,coverage:{...result.coverage,pending}};
}
